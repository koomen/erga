// Deep checks for document/api/uploads.ts (waits, write/writeNow, arrive/arrived, upload/uploaded, mayAdd, addBytes, putFile, bytesUsed, sizeOf).

import * as Effect from "effect/Effect";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import type { DocumentInfo } from "../../../document/life/document.ts";
import { isArrival, isUpload, stepWaits, unwait, Uploads, uploadsNow } from "../../../document/api/uploads.ts";
import type { TabSocket } from "../../../document/room/participants.ts";
import { TEXT_MAX } from "../../../document/model/content.ts";
import { KEYS } from "../../../document/store/storage.ts";
import { sha256Hex } from "../../../shared/bytes.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { adaHdrs, assertEq, assertTrue, boHdrs, enc, handleFast, makeRichDeps, makeSockets, parseJsonMsgs } from "./room-http-harness.ts";

function chunkedStream(chunks: Uint8Array[], onPull?: (index: number) => void | Promise<void>, onCancel?: () => void) {
  let i = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        if (i >= chunks.length) {
          c.close();
          return;
        }
        await onPull?.(i);
        c.enqueue(chunks[i++]);
      },
      cancel() {
        onCancel?.();
      },
    },
    { highWaterMark: 0 }
  );
}

const BIG_BIN = new Uint8Array(TEXT_MAX + 32);
BIG_BIN.fill(0x41);
const BIG_BIN_HASH = await sha256Hex(BIG_BIN);

const BIG_TEXT = "x".repeat(TEXT_MAX + 16);

export async function checkUploadsDeep(): Promise<void> {
  // 1. isUpload & isArrival truth tables
  const hex64 = "a".repeat(64);
  assertEq(isUpload(new Request("https://example.com/api/files/a.txt", { method: "PUT" })), true, "isUpload PUT /api/files/");
  assertEq(isUpload(new Request("https://example.com/api/files/a.txt", { method: "GET" })), false, "isUpload GET false");
  assertEq(isUpload(new Request("https://example.com/api/other/a.txt", { method: "PUT" })), false, "isUpload other path false");
  assertEq(isArrival(new Request(`https://example.com/api/blobs/${hex64}`, { method: "PUT" })), true, "isArrival PUT 64 hex");
  assertEq(isArrival(new Request(`https://example.com/api/blobs/${hex64}`, { method: "GET" })), false, "isArrival GET false");
  assertEq(isArrival(new Request("https://example.com/api/blobs/abcd", { method: "PUT" })), false, "isArrival short false");
  assertEq(
    isArrival(new Request(`https://example.com/api/blobs/${"A".repeat(64)}`, { method: "PUT" })),
    false,
    "isArrival uppercase false"
  );

  // 2. stepWaits, unwait, uploadsNow direct checks (including spy verifying no-op skips delete & put!)
  const waitStore = new MemoryStorage();
  let waitPuts = 0;
  let waitDels = 0;
  const origPut = waitStore.put.bind(waitStore);
  const origDel = waitStore.delete.bind(waitStore);
  waitStore.put = ((...args: Parameters<typeof origPut>) => {
    waitPuts++;
    return origPut(...args);
  }) as typeof waitStore.put;
  waitStore.delete = ((...args: Parameters<typeof origDel>) => {
    waitDels++;
    return origDel(...args);
  }) as typeof waitStore.delete;
  assertEq(await unwait(waitStore, "missing.bin"), false, "unwait missing false");
  await stepWaits(waitStore, { on: "remove", path: "absent.bin", now: Date.now() });
  assertEq([waitPuts, waitDels], [0, 0], "stepWaits no-op skips put and delete");
  await stepWaits(waitStore, {
    on: "write",
    files: { "w1.bin": { hash: hex64, size: 10 } },
    by: { who: { login: "ada" }, name: "Ada", origin: "https://example.com" },
    now: Date.now(),
  });
  assertEq([waitPuts, waitDels], [1, 0], "stepWaits write puts without delete");
  assertTrue("w1.bin" in (await uploadsNow(waitStore)).files, "uploadsNow lists w1.bin");
  // Update existing wait (different hash -> changed.length > 0)
  await stepWaits(waitStore, {
    on: "write",
    files: { "w1.bin": { hash: "b".repeat(64), size: 20 } },
    by: { who: { login: "ada" }, name: "Ada", origin: "https://example.com" },
    now: Date.now(),
  });
  assertEq((await uploadsNow(waitStore)).files["w1.bin"]?.size, 20, "stepWaits updates existing wait");
  assertEq(await unwait(waitStore, "w1.bin"), true, "unwait present true");
  assertEq(await unwait(waitStore, "w1.bin"), false, "unwait second time false");
  assertEq(Object.keys((await uploadsNow(waitStore)).files).length, 0, "uploadsNow empty after unwait");

  // 3. Uploads.write on missing doc -> NoSuchDocument with non-empty message
  const missingHost = new DocumentHost(makeRichDeps(new MemoryStorage(), new MemoryBlobs()));
  const missWrite = await Effect.runPromise(Effect.result(missingHost.write({ "a.txt": "hi" }, [])));
  assertTrue(
    missWrite._tag === "Failure" && missWrite.failure._tag === "NoSuchDocument" && missWrite.failure.message.includes("no such document"),
    "write on missing doc fails NoSuchDocument"
  );

  // 4. Disk doc (info.disk with only: true and only: false): write refusals (single file, non-text, remove)
  const diskBacking = new MemoryStorage();
  await diskBacking.put(KEYS.file + "solo.html", enc("<h1>Solo</h1>"));
  const diskOnlyHost = new DocumentHost(makeRichDeps(new MemoryStorage(), undefined, { noBlobs: true, diskStorage: diskBacking }));
  await Effect.runPromise(diskOnlyHost.link("ada", "d-disk", "solo.html", { path: "/tmp/p", slug: "p", only: true }));
  const wDiskOnly = await Effect.runPromise(diskOnlyHost.write({ "other.html": "<p>no</p>", "solo.html": "<h1>OK</h1>" }, ["other.html"]));
  assertEq(wDiskOnly.written, ["solo.html"], "disk only writes index");
  assertTrue(
    wDiskOnly.refused.some((r) => r.path === "other.html" && r.why.includes("single file")),
    "disk only refuses non-index"
  );
  assertTrue(
    wDiskOnly.refused.some((r) => r.path === "other.html" && r.why.includes("deleted this way")),
    "disk refuses remove"
  );

  const diskMultiBacking = new MemoryStorage();
  await diskMultiBacking.put(KEYS.file + "index.html", enc("<h1>D</h1>"));
  const diskMultiHost = new DocumentHost(makeRichDeps(new MemoryStorage(), undefined, { noBlobs: true, diskStorage: diskMultiBacking }));
  await Effect.runPromise(diskMultiHost.link("ada", "d-disk2", "index.html", { path: "/tmp/p2", slug: "p2", only: false }));
  const wDiskBin = await Effect.runPromise(
    diskMultiHost.write({ "bad.txt": new Uint8Array([0xff, 0xfe]), "pic.png": new Uint8Array([1, 2, 3]) }, [])
  );
  assertTrue(
    wDiskBin.refused.some((r) => r.path === "bad.txt" && r.why.includes("not UTF-8")),
    "no-blob refuses invalid UTF-8 text"
  );
  assertTrue(
    wDiskBin.refused.some((r) => r.path === "pic.png" && r.why.includes("only text files")),
    "disk refuses binary write"
  );

  // 5. No-blob non-disk server: BlobRef refused ("keeps no blobs"), binary written directly to storage FILE + path, BOM stripped!
  const noBlobStore = new MemoryStorage();
  const noBlobHost = new DocumentHost(makeRichDeps(noBlobStore, undefined, { noBlobs: true, maxProjectGb: 0.000001 }));
  await Effect.runPromise(noBlobHost.create("ada", "d-nb", { "index.html": "<p>x</p>" }, "index.html", { expires: null }));
  const wNoBlob = await Effect.runPromise(
    noBlobHost.write(
      {
        "bom.txt": new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x62]),
        "raw.bin": new Uint8Array([1, 2, 3, 4]),
        "str.png": "raw-str",
        "ref.bin": { hash: hex64, size: 10, at: 1 },
      },
      []
    )
  );
  assertEq(wNoBlob.written.sort(), ["bom.txt", "raw.bin", "str.png"], "no-blob writes bom text, raw bin, and string bin");
  assertEq((await noBlobHost.roomText("bom.txt"))?.toString(), "ab", "utf8 strips BOM (ignoreBOM: false)");
  assertEq([...((await noBlobStore.get<Uint8Array>(KEYS.file + "raw.bin")) ?? [])], [1, 2, 3, 4], "no-blob stores raw bin in FILE");
  assertEq(
    new TextDecoder().decode((await noBlobStore.get<Uint8Array>(KEYS.file + "str.png")) ?? new Uint8Array()),
    "raw-str",
    "no-blob encodes string binary to FILE"
  );
  assertTrue(
    wNoBlob.refused.some((r) => r.path === "ref.bin" && r.why.includes("Erga keeps no file")),
    "no-blob refuses unkept ref"
  );
  // Replacing raw.bin via PUT /api/files/raw.bin uses sizeOf storage fallback!
  const putRawReplace = await handleFast(
    noBlobHost.handle(
      new Request("https://example.com/api/files/raw.bin", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "4" },
        body: new Uint8Array([9, 8, 7, 6]),
      })
    )
  );
  const putRawJson = (await putRawReplace.json()) as { ok: boolean; kind: string; replaced: boolean };
  assertEq(putRawReplace.status, 200, "no-blob PUT raw replace 200");
  assertEq(putRawJson.kind, "file", "no-blob PUT raw kind file");
  assertEq(putRawJson.replaced, true, "no-blob PUT raw replaced true");

  // 6. Full blob-enabled host: writeNow branches (kept refs, unkept refs, big text, syntax problems, remove index/existing/missing, by as Participant/Act/undefined)
  const storage = new MemoryStorage();
  const blobs = new MemoryBlobs();
  const { socks, sockets } = makeSockets();
  const sent: unknown[] = [];
  let maxFileMb = 100;
  let maxProjectGb = 5;
  let boRole: "editor" | "viewer" = "editor";
  const deps = makeRichDeps(storage, blobs, {
    perms: [
      { login: "ada", role: "owner" },
      { login: "bo", role: "editor" },
    ],
  });
  const baseDir = deps.directory;
  deps.directory = {
    ...baseDir,
    permissions: async () => [
      { login: "ada", role: "owner" },
      { login: "bo", role: boRole },
    ],
    config: {
      get: async (k) => (k === "max_file_mb" ? maxFileMb : k === "max_project_gb" ? maxProjectGb : null),
    },
  };
  const host = new DocumentHost(deps, sockets);
  await Effect.runPromise(host.create("ada", "doc1", { "index.html": "<h1>Init</h1>" }, "index.html", { expires: null }));
  const opened = (await Effect.runPromise(
    host.admit(
      new Request("https://example.com/api/doc", {
        headers: { [DOC_HEADERS.person]: JSON.stringify({ id: "ada", name: "Ada" }), [DOC_HEADERS.access]: "edit" },
      })
    )
  ))!;
  const ws: TabSocket = { send: (m) => sent.push(m), close: () => {} };
  socks.set(ws, { id: "t1", readOnly: false, epoch: opened.room.epoch, person: { id: "ada", name: "Ada" }, events: true });
  host.participants.join(ws);

  // Create a folder "dir" so we can test folder collision
  await Effect.runPromise(host.call((c) => c.treeOp({ op: "new_folder", path: "dir" }, { login: "ada" })));

  // Seed blobs in store: valid UTF-8 text blob, invalid UTF-8 blob on .txt path, and big binary blob
  const textBlobBytes = enc("promoted-text");
  const textBlobHash = await sha256Hex(textBlobBytes);
  await blobs.put(textBlobHash, textBlobBytes, textBlobBytes.length);
  const badUtf8Bytes = new Uint8Array([0xff, 0xfe, 0xfd]);
  const badUtf8Hash = await sha256Hex(badUtf8Bytes);
  await blobs.put(badUtf8Hash, badUtf8Bytes, badUtf8Bytes.length);
  const binBlobBytes = new Uint8Array([1, 2, 3, 4, 5]);
  const binBlobHash = await sha256Hex(binBlobBytes);
  await blobs.put(binBlobHash, binBlobBytes, binBlobBytes.length);

  const writerAda = { who: { login: "ada" }, name: "Ada", origin: "https://example.com" };
  const participantAda = opened.participants.of({ id: "ada", name: "Ada" }, null, true);
  const wFull = await Effect.runPromise(
    host.write(
      {
        "promoted.txt": { hash: textBlobHash, size: 999, at: 1 }, // kept text -> promoted to room text!
        "badutf8.txt": { hash: badUtf8Hash, size: 999, at: 1 }, // kept invalid UTF-8 on .txt -> stored as blob with kept.size!
        "kept.bin": { hash: binBlobHash, size: 999, at: 1 }, // kept bin -> putBlob using kept.size (5, not 999)!
        "index.html": BIG_TEXT, // > TEXT_MAX on index.html -> refused!
        "huge.txt": BIG_TEXT, // > TEXT_MAX on non-index -> stored as blob!
        "bad.js": "function (\nfunction (\nfunction (\nfunction (\nfunction (\nfunction (\n", // syntax problems capped at 5
        "missing-nosize.bin": { hash: "c".repeat(64), size: 0, at: 1 }, // size 0 -> refused with "give its size"
        "missing-frac.bin": { hash: "d".repeat(64), size: 1.5, at: 1 }, // non-int -> refused with "give its size"
        dir: { hash: "e".repeat(64), size: 10, at: 1 }, // folder collision -> refused
      },
      ["index.html", "nonexistent.txt"],
      participantAda,
      writerAda
    )
  );
  assertEq((await host.roomText("promoted.txt"))?.toString(), "promoted-text", "kept text blob promoted to room text");
  assertEq((await storage.get<{ size: number }>(KEYS.ref + "kept.bin"))?.size, 5, "kept blob uses store size");
  assertEq((await storage.get<{ size: number }>(KEYS.ref + "badutf8.txt"))?.size, 3, "invalid utf8 text blob stored as blob");
  assertTrue(wFull.written.includes("huge.txt"), "text > TEXT_MAX stored as blob");
  assertTrue(
    wFull.refused.some((r) => r.path === "index.html" && r.why.includes("document's page, which is text")),
    "big text on index refused"
  );
  assertTrue(
    wFull.refused.some((r) => r.path === "index.html" && r.why === "it's the document's page"),
    "remove index refused"
  );
  assertTrue(
    wFull.refused.some((r) => r.path === "missing-nosize.bin" && r.why.includes("give its size")),
    "wait size 0 refused"
  );
  assertTrue(
    wFull.refused.some((r) => r.path === "missing-frac.bin" && r.why.includes("give its size")),
    "wait non-int size refused"
  );
  assertTrue(
    wFull.refused.some((r) => r.path === "dir" && r.why.includes("folder")),
    "wait over folder refused"
  );
  assertTrue(Array.isArray(wFull.problems) && wFull.problems.length >= 1 && wFull.problems.length <= 5, "write collects syntax problems");
  assertEq(wFull.removed, [], "removing missing file not in removed");

  // Exact TEXT_MAX bytes (.txt): treated as text via write (bytes & kept blob ref) and PUT /api/files!
  const exactTextBytes = new Uint8Array(TEXT_MAX);
  exactTextBytes.fill(0x61);
  const exactTextHash = await sha256Hex(exactTextBytes);
  await blobs.put(exactTextHash, exactTextBytes, exactTextBytes.length);
  const wExact = await Effect.runPromise(
    host.write({ "exact-bytes.txt": exactTextBytes, "exact-ref.txt": { hash: exactTextHash, size: exactTextBytes.length, at: 1 } }, [], {
      login: "ada",
      via: "their agent",
      grant: "g1",
    })
  );
  assertEq(wExact.written.sort(), ["exact-bytes.txt", "exact-ref.txt"], "exact TEXT_MAX written as text");
  assertEq((await host.roomText("exact-bytes.txt"))?.length, TEXT_MAX, "exact TEXT_MAX bytes in room text");
  assertEq((await host.roomText("exact-ref.txt"))?.length, TEXT_MAX, "exact TEXT_MAX kept ref in room text");

  // Unapplied rebase drops across write(), PUT /api/files/*, PUT /api/blobs/*, and putFile()!
  await Effect.runPromise(host.write({ "conflict.html": '<div class="base">hi</div>' }, []));
  const seedConflict = async () => {
    await Effect.runPromise(opened.room.push("conflict.html", '<div class="room">hi</div>', "storage", null, participantAda));
    await Effect.runPromise(opened.room.flush);
    await storage.put(KEYS.file + "conflict.html", enc('<div class="base">hi</div>'));
  };
  await seedConflict();
  const wPartial = await Effect.runPromise(host.write({ "conflict.html": '<div class="up">hi</div>' }, [], participantAda));
  assertEq(wPartial.partial, true, "write() partial=true on tag conflict");
  assertTrue((wPartial.unapplied?.length ?? 0) >= 1 && wPartial.unapplied?.[0]?.path === "conflict.html", "write() unapplied populated");

  await seedConflict();
  const upPartial = (await (
    await handleFast(
      host.handle(
        new Request("https://example.com/api/files/conflict.html", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": String(enc('<div class="up2">hi</div>').length) },
          body: '<div class="up2">hi</div>',
        })
      )
    )
  ).json()) as { partial?: boolean; unapplied?: { path: string }[] };
  assertEq(upPartial.partial, true, "PUT /api/files partial=true on tag conflict");
  assertTrue((upPartial.unapplied?.length ?? 0) >= 1, "PUT /api/files unapplied populated");

  await seedConflict();
  const arrConfBytes = enc('<div class="up3">hi</div>');
  const arrConfHash = await sha256Hex(arrConfBytes);
  await Effect.runPromise(
    host.write({ "conflict.html": { hash: arrConfHash, size: arrConfBytes.length, at: 1 } }, [], { login: "ada" }, writerAda)
  );
  const arrPartial = (await (
    await handleFast(
      host.handle(
        new Request(`https://example.com/api/blobs/${arrConfHash}`, {
          method: "PUT",
          headers: { "content-length": String(arrConfBytes.length) },
          body: arrConfBytes,
        })
      )
    )
  ).json()) as { partial?: boolean; unapplied?: { path: string }[] };
  assertEq(arrPartial.partial, true, "PUT /api/blobs partial=true on tag conflict");
  assertTrue((arrPartial.unapplied?.length ?? 0) >= 1, "PUT /api/blobs unapplied populated");

  // Direct Uploads.write touch/flush gating: refused-only skips touch, removed-only calls touch
  let touchCount = 0;
  const touchUploads = new Uploads({
    deps,
    room: async () => opened,
    info: async () => (await storage.get<DocumentInfo>(KEYS.meta))!,
    hold: (w) => w,
    touch: async () => {
      touchCount++;
    },
    roleOf: async () => "owner",
    tell: () => {},
  });
  await Effect.runPromise(touchUploads.write({ "onlyrefused.bin": { hash: "0".repeat(64), size: 5, at: 1 } }, []));
  assertEq(touchCount, 0, "write with only refused skips touch");
  await Effect.runPromise(touchUploads.write({}, ["exact-ref.txt"]));
  assertEq(touchCount, 1, "write with only removed calls touch");

  // Unkept blob without writer -> refuses with plain "Erga keeps no file..." (no "give its size")
  const wNoWriter = await Effect.runPromise(host.write({ "nowriter.bin": { hash: "f".repeat(64), size: 10, at: 1 } }, ["promoted.txt"]));
  assertTrue(
    wNoWriter.refused.some((r) => r.path === "nowriter.bin" && r.why.includes("Erga keeps no file") && !r.why.includes("give its size")),
    "unkept ref without writer refuses cleanly"
  );
  assertEq(wNoWriter.removed, ["promoted.txt"], "remove existing file succeeds");

  // 7. PUT /api/files/* (upload / uploaded) exhaustive checks
  // 403 viewer
  const upViewer = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/v.txt", { method: "PUT", headers: { ...boHdrs, "content-length": "1" }, body: "x" })
    )
  );
  // Note: bo is editor right now, switch bo to viewer to get 403
  boRole = "viewer";
  await Effect.runPromise(
    host.setPermissions([
      { login: "ada", role: "owner" },
      { login: "bo", role: "viewer" },
    ])
  );
  const upViewer403 = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/v.txt", { method: "PUT", headers: { ...boHdrs, "content-length": "1" }, body: "x" })
    )
  );
  assertEq(upViewer.status, 200, "editor upload 200");
  assertEq(upViewer403.status, 403, "viewer upload 403");
  assertEq(upViewer403.headers.get("cache-control"), "no-store", "upload error cache-control no-store");
  assertEq(await upViewer403.json(), { ok: false, error: "You can only view this document." }, "viewer upload 403 body");
  boRole = "editor";
  await Effect.runPromise(
    host.setPermissions([
      { login: "ada", role: "owner" },
      { login: "bo", role: "editor" },
    ])
  );

  // 400 bad path, 404 missing doc, 411 missing/non-int/negative Content-Length, 0-byte upload succeeds 200
  const upBadPath = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/..%2Fx", { method: "PUT", headers: { ...adaHdrs, "content-length": "1" }, body: "x" })
    )
  );
  assertEq(upBadPath.status, 400, "upload bad path 400");
  assertTrue(((await upBadPath.json()) as { error: string }).error.includes("PUT /api/files/<path>"), "upload bad path error");
  const upDotPath = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/.hidden", { method: "PUT", headers: { ...adaHdrs, "content-length": "1" }, body: "x" })
    )
  );
  assertEq(upDotPath.status, 400, "upload dot path 400");
  const upMissDoc = await handleFast(
    new Uploads({
      deps,
      room: async () => null,
      info: async () => null,
      hold: (w) => w,
      touch: async () => {},
      roleOf: async () => "owner",
      tell: () => {},
    }).upload(
      new Request("https://example.com/api/files/a.txt", {
        method: "PUT",
        headers: { [DOC_HEADERS.access]: "edit", ...adaHdrs, "content-length": "1" },
        body: "x",
      })
    )
  );
  assertEq(upMissDoc.status, 404, "upload missing doc 404");
  assertEq(await upMissDoc.json(), { ok: false, error: "There's no such document." }, "upload missing doc body");

  for (const cl of [null, "1.5", "-1"]) {
    const hdrs: Record<string, string> = { ...adaHdrs };
    if (cl != null) hdrs["content-length"] = cl;
    const r411 = await handleFast(
      host.handle(new Request("https://example.com/api/files/cl.txt", { method: "PUT", headers: hdrs, body: "x" }))
    );
    assertEq(r411.status, 411, `upload bad Content-Length (${cl}) -> 411`);
    assertTrue(((await r411.json()) as { error: string }).error.includes("Content-Length"), "upload 411 error");
  }
  const upZero = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/zero.txt", { method: "PUT", headers: { ...adaHdrs, "content-length": "0" }, body: "" })
    )
  );
  assertEq(upZero.status, 200, "upload 0-byte file 200");

  // megabytes() formatting across exact boundaries (1.5 MB, 10 MB, 1.00 GB, 1.50 GB) & exact max_file_mb limit
  maxFileMb = 1;
  const rExactFileOk = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/exact-1mb.bin", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": String(1_000_000), "x-erga-sha256": BIG_BIN_HASH },
        body: chunkedStream([]),
      })
    )
  );
  assertEq(rExactFileOk.status, 400, "exact max_file_mb passes 413 limit check");
  const rSmallMb = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/s.bin", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "1500000" },
        body: chunkedStream([]),
      })
    )
  );
  assertEq(rSmallMb.status, 413, "max_file_mb 1.5MB 413");
  assertTrue(((await rSmallMb.json()) as { error: string }).error.includes("1.5 MB"), "megabytes < 10 MB format");
  const rTenMb = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/ten.bin", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "10000000" },
        body: chunkedStream([]),
      })
    )
  );
  assertTrue(((await rTenMb.json()) as { error: string }).error.includes("10 MB"), "megabytes == 10 MB format");
  const rOneGb = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/onegb.bin", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "1000000000" },
        body: chunkedStream([]),
      })
    )
  );
  assertTrue(((await rOneGb.json()) as { error: string }).error.includes("1.00 GB"), "megabytes == 1 GB format");
  const wMaxFileLimit = await Effect.runPromise(
    host.write({ "over-file.bin": { hash: "8".repeat(64), size: 1_000_001, at: 1 } }, [], { login: "ada" }, writerAda)
  );
  assertEq(wMaxFileLimit.refused[0]?.limit?.setting, "max_file_mb", "max_file_mb limit setting");
  maxFileMb = 100;

  // Folder collision (409) and inside-a-file collision (409)
  const upFolder = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/dir", { method: "PUT", headers: { ...adaHdrs, "content-length": "1" }, body: "x" })
    )
  );
  assertEq(upFolder.status, 409, "upload over folder 409");
  const upInFile = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/index.html/child.txt", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "1" },
        body: "x",
      })
    )
  );
  assertEq(upInFile.status, 409, "upload inside file 409");
  assertTrue(((await upInFile.json()) as { error: string }).error.includes("index.html is a file"), "upload inside file error");

  // BUFFER_MAX (25 MB) without x-erga-sha256 -> 400 (and direct Uploads.upload reads zero bytes!)
  const upBufMax = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/big.bin", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "26000000" },
        body: chunkedStream([new Uint8Array([1])]),
      })
    )
  );
  assertEq(upBufMax.status, 400, "upload > BUFFER_MAX without sha256 -> 400");
  assertTrue(((await upBufMax.json()) as { error: string }).error.includes("26 MB"), "BUFFER_MAX error mentions 26 MB");

  const directActive = new Uploads({
    deps,
    room: async () => opened,
    info: async () => (await storage.get<DocumentInfo>(KEYS.meta))!,
    hold: (w) => w,
    touch: async () => {},
    roleOf: async () => "owner",
    tell: (m) => sent.push(m),
  });
  const broken = await handleFast(
    directActive.upload(
      new Request("https://example.com/api/files/broken.txt", {
        method: "PUT",
        headers: { [DOC_HEADERS.access]: "edit", ...adaHdrs, "content-length": "1" },
        body: new ReadableStream({
          start(controller) {
            controller.error(new Error("lost connection"));
          },
        }),
      })
    )
  );
  assertEq(broken.status, 400, "a failed request body is an upload refusal");
  const head = blobs.head;
  try {
    blobs.head = async () => {
      throw new Error("store unavailable");
    };
    const result = await Effect.runPromise(
      Effect.result(
        directActive.upload(
          new Request("https://example.com/api/files/broken.bin", {
            method: "PUT",
            headers: { [DOC_HEADERS.access]: "edit", ...adaHdrs, "content-length": String(TEXT_MAX + 1), "x-erga-sha256": "a".repeat(64) },
          })
        )
      )
    );
    assertTrue(
      result._tag === "Failure" && result.failure._tag === "StoreError" && result.failure.message === "store unavailable",
      "blob lookup failure stays typed"
    );
  } finally {
    blobs.head = head;
  }
  let bufRead = false;
  const directBufMax = await handleFast(
    directActive.upload(
      new Request("https://example.com/api/files/big.bin", {
        method: "PUT",
        headers: { [DOC_HEADERS.access]: "edit", ...adaHdrs, "content-length": "26000000" },
        body: chunkedStream([new Uint8Array([1])], () => {
          bufRead = true;
        }),
      })
    )
  );
  assertEq(directBufMax.status, 400, "direct upload > BUFFER_MAX 400");
  assertEq(bufRead, false, "direct upload > BUFFER_MAX does not read body");

  // Body length != Content-Length -> 400
  const upLenDiff = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/len.txt", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "10" },
        body: "short",
      })
    )
  );
  assertEq(upLenDiff.status, 400, "upload body length mismatch 400");

  // Small text new (replaced: false), then replace (replaced: true), then JS with syntax problem, then small binary (kind: file, hash), then binary over index.html (409)
  const upTxt1 = (await (
    await handleFast(
      host.handle(
        new Request("https://example.com/api/files/drop.js", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": "11" },
          body: "const x=1;\n",
        })
      )
    )
  ).json()) as { ok: boolean; kind: string; replaced: boolean; problems?: unknown[] };
  assertEq(upTxt1.ok, true, "upload small text ok");
  assertEq(upTxt1.kind, "text", "upload small text kind");
  assertEq(upTxt1.replaced, false, "upload small text new replaced=false");
  assertTrue(!("problems" in upTxt1) && !("hash" in upTxt1), "clean drop.js no problems/hash");
  const upExactTxt = (await (
    await handleFast(
      host.handle(
        new Request("https://example.com/api/files/exact-put.txt", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": String(TEXT_MAX), "x-erga-sha256": exactTextHash },
          body: exactTextBytes,
        })
      )
    )
  ).json()) as { ok: boolean; kind: string };
  assertEq(upExactTxt.kind, "text", "PUT /api/files exact TEXT_MAX with sha256 still text");

  const upTxt2 = (await (
    await handleFast(
      host.handle(
        new Request("https://example.com/api/files/drop.js", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": "10" },
          body: "function (",
        })
      )
    )
  ).json()) as { ok: boolean; replaced: boolean; problems?: unknown[] };
  assertEq(upTxt2.replaced, true, "upload small text replace replaced=true");
  assertTrue(Array.isArray(upTxt2.problems) && upTxt2.problems.length >= 1, "upload drop.js syntax problems");

  const upSmallBin = (await (
    await handleFast(
      host.handle(
        new Request("https://example.com/api/files/drop.png", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": "4" },
          body: new Uint8Array([1, 2, 3, 4]),
        })
      )
    )
  ).json()) as { ok: boolean; kind: string; hash?: string; replaced: boolean };
  assertEq(upSmallBin.ok, true, "upload small bin ok");
  assertEq(upSmallBin.kind, "file", "upload small bin kind");
  assertTrue(
    typeof upSmallBin.hash === "string" && upSmallBin.hash.length === 64 && !("problems" in upSmallBin),
    "upload small bin hash & no problems"
  );

  const upBinIdx = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/index.html", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "2" },
        body: new Uint8Array([0xff, 0xfe]),
      })
    )
  );
  assertEq(upBinIdx.status, 409, "upload binary onto index.html 409");

  // Big streaming upload (> TEXT_MAX) with x-erga-sha256 (uppercase + spaces trimmed & lowercased!):
  // (a) onto index.html -> 409
  const upBigIdx = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/index.html", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": String(BIG_BIN.length), "x-erga-sha256": ` ${BIG_BIN_HASH.toUpperCase()} ` },
        body: BIG_BIN,
      })
    )
  );
  assertEq(upBigIdx.status, 409, "upload big stream onto index.html 409");

  // (b) fresh stream with WRONG hash -> 400 (blobs.put throws BlobMismatch)
  const wrongHash = "1".repeat(64);
  const upBigBad = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/stream-bad.bin", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": String(BIG_BIN.length), "x-erga-sha256": wrongHash },
        body: BIG_BIN,
      })
    )
  );
  assertEq(upBigBad.status, 400, "upload big stream bad hash 400");
  assertTrue(((await upBigBad.json()) as { error: string }).error.includes("Check its x-erga-sha256"), "bad stream hash message");

  // (c) fresh valid stream -> 200
  const upBigOk = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/stream.bin", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": String(BIG_BIN.length), "x-erga-sha256": ` ${BIG_BIN_HASH.toUpperCase()} ` },
        body: BIG_BIN,
      })
    )
  );
  const upBigOkJson = (await upBigOk.json()) as { ok: boolean; kind: string; hash: string; replaced: boolean };
  assertEq(upBigOk.status, 200, "upload big stream fresh 200");
  assertEq(upBigOkJson.ok, true, "upload big stream ok true");
  assertEq(upBigOkJson.kind, "file", "upload big stream kind file");
  assertEq(upBigOkJson.hash, BIG_BIN_HASH, "upload big stream hash normalized");
  assertEq(upBigOkJson.replaced, false, "upload big stream replaced=false");

  const origBlobsPut = blobs.put.bind(blobs);
  blobs.put = async () => {
    throw "raw-put-fail";
  };
  const upRawThrow = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/raw-throw.bin", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": String(BIG_BIN.length), "x-erga-sha256": "7".repeat(64) },
        body: BIG_BIN,
      })
    )
  );
  blobs.put = origBlobsPut;
  assertEq(upRawThrow.status, 400, "upload blobs.put non-Error throw 400");
  assertTrue(((await upRawThrow.json()) as { error: string }).error.includes("raw-put-fail"), "upload blobs.put non-Error text");

  // (d) dedup mismatch size -> 400; dedup matching size -> 200 & cancels body!
  const upBigDedupDiff = await handleFast(
    host.handle(
      new Request("https://example.com/api/files/stream2.bin", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": String(BIG_BIN.length + 1), "x-erga-sha256": BIG_BIN_HASH },
        body: chunkedStream([]),
      })
    )
  );
  assertEq(upBigDedupDiff.status, 400, "upload big stream dedup size diff 400");

  let dedupCancelled = false;
  const upBigDedupOk = await handleFast(
    directActive.upload(
      new Request("https://example.com/api/files/stream.bin", {
        method: "PUT",
        headers: { [DOC_HEADERS.access]: "edit", ...adaHdrs, "content-length": String(BIG_BIN.length), "x-erga-sha256": BIG_BIN_HASH },
        body: chunkedStream([BIG_BIN], undefined, () => {
          dedupCancelled = true;
        }),
      })
    )
  );
  assertEq(upBigDedupOk.status, 200, "upload big stream dedup 200");
  assertEq(((await upBigDedupOk.json()) as { replaced: boolean }).replaced, true, "upload big stream dedup replaced=true");
  assertEq(dedupCancelled, true, "upload big stream dedup cancels body");

  // (e) max_project_gb exact boundary: non-BlobRef junk under KEYS.ref ignored; replacing existing text/blob subtracts sizeOf(path) so exact 1000 fits and 1001 fails!
  const capStorage = new MemoryStorage();
  const capBlobs = new MemoryBlobs();
  const capHost = new DocumentHost(makeRichDeps(capStorage, capBlobs, { maxProjectGb: 0.000001 })); // 1000 bytes
  await Effect.runPromise(
    capHost.create("ada", "d-cap", { "index.html": "a".repeat(500), "pic.png": new Uint8Array(400) }, "index.html", { expires: null })
  );
  await capStorage.put(KEYS.ref + "junk", { notABlobRef: true, size: 9999 });
  const capExactFit = await handleFast(
    capHost.handle(
      new Request("https://example.com/api/files/fit.txt", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "100" },
        body: "b".repeat(100),
      })
    )
  );
  assertEq(capExactFit.status, 200, "cap exact 1000 bytes fits (and junk ref ignored)");
  const capOver = await handleFast(
    capHost.handle(
      new Request("https://example.com/api/files/over.txt", { method: "PUT", headers: { ...adaHdrs, "content-length": "1" }, body: "x" })
    )
  );
  assertEq(capOver.status, 413, "cap 1001 bytes over limit 413");
  const capRepTxt = await handleFast(
    capHost.handle(
      new Request("https://example.com/api/files/index.html", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "500" },
        body: "c".repeat(500),
      })
    )
  );
  assertEq(capRepTxt.status, 200, "cap replace text exact 1000 fits");
  const capRepTxtOver = await handleFast(
    capHost.handle(
      new Request("https://example.com/api/files/index.html", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "501" },
        body: "c".repeat(501),
      })
    )
  );
  assertEq(capRepTxtOver.status, 413, "cap replace text 1001 refused");
  const capRepBlob = await handleFast(
    capHost.handle(
      new Request("https://example.com/api/files/pic.png", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "400" },
        body: new Uint8Array(400),
      })
    )
  );
  assertEq(capRepBlob.status, 200, "cap replace blob exact 1000 fits");
  const capRepBlobOver = await handleFast(
    capHost.handle(
      new Request("https://example.com/api/files/pic.png", {
        method: "PUT",
        headers: { ...adaHdrs, "content-length": "401" },
        body: new Uint8Array(401),
      })
    )
  );
  assertEq(capRepBlobOver.status, 413, "cap replace blob 1001 refused");

  // 8. PUT /api/blobs/<sha-256> (arrive / arrived) exhaustive checks
  // No wait -> 404 + body cancelled
  let noWaitCancelled = false;
  const arr404 = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${"9".repeat(64)}`, {
        method: "PUT",
        headers: { "content-length": "3" },
        body: chunkedStream([enc("abc")], undefined, () => {
          noWaitCancelled = true;
        }),
      })
    )
  );
  assertEq(arr404.status, 404, "arrive no wait 404");
  assertEq(arr404.headers.get("cache-control"), "no-store", "arrive 404 cache-control");
  assertEq(((await arr404.json()) as { ok: boolean }).ok, false, "arrive 404 ok:false");
  assertEq(noWaitCancelled, true, "arrive 404 cancels body");

  // Small wait: wrong origin -> 404, wrong Content-Length -> 400, overflow stream -> 400 + cancelled, short stream -> 400, null body -> 400, wrong hash -> 400, valid multi-chunk with progress throttle -> 200!
  const smBytes = enc("hello-arrive-chunks");
  const smHash = await sha256Hex(smBytes);
  await Effect.runPromise(host.write({ "arr.txt": { hash: smHash, size: smBytes.length, at: 1 } }, [], { login: "ada" }, writerAda));

  const arrWrongOrigin = await handleFast(
    host.handle(
      new Request(`https://other.example.com/api/blobs/${smHash}`, {
        method: "PUT",
        headers: { "content-length": String(smBytes.length) },
        body: smBytes,
      })
    )
  );
  assertEq(arrWrongOrigin.status, 404, "arrive wrong origin 404");

  const arrWrongCl = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${smHash}`, { method: "PUT", headers: { "content-length": "999" }, body: smBytes })
    )
  );
  assertEq(arrWrongCl.status, 400, "arrive wrong Content-Length 400");

  let overCancelled = false;
  const arrOver = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${smHash}`, {
        method: "PUT",
        headers: { "content-length": String(smBytes.length) },
        body: chunkedStream([smBytes, enc("extra")], undefined, () => {
          overCancelled = true;
        }),
      })
    )
  );
  assertEq(arrOver.status, 400, "arrive overflow stream 400");
  assertEq(overCancelled, true, "arrive overflow cancels reader");

  const arrShort = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${smHash}`, {
        method: "PUT",
        headers: { "content-length": String(smBytes.length) },
        body: chunkedStream([smBytes.subarray(0, 4)]),
      })
    )
  );
  assertEq(arrShort.status, 400, "arrive short stream 400");

  const arrNull = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${smHash}`, { method: "PUT", headers: { "content-length": String(smBytes.length) } })
    )
  );
  assertEq(arrNull.status, 400, "arrive null body 400");

  const arrBadHash = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${smHash}`, {
        method: "PUT",
        headers: { "content-length": String(smBytes.length) },
        body: enc("X".repeat(smBytes.length)),
      })
    )
  );
  assertEq(arrBadHash.status, 400, "arrive bad sha256 400");

  // Multi-chunk valid arrival with stubbed Date.now testing exact 200ms progress throttle (199ms skipped, +1ms=200ms fires)!
  const origNow = Date.now;
  let fakeNow = 10_000;
  Date.now = () => fakeNow;
  try {
    sent.length = 0;
    const p1 = smBytes.subarray(0, 5);
    const p2 = smBytes.subarray(5, 10);
    const p3 = smBytes.subarray(10);
    const arrOk = await handleFast(
      host.handle(
        new Request(`https://example.com/api/blobs/${smHash}`, {
          method: "PUT",
          headers: { "content-length": String(smBytes.length) },
          body: chunkedStream([p1, p2, p3], (idx) => {
            if (idx === 1) fakeNow += 199; // 199 < 200 -> throttled (no tell)
            if (idx === 2) fakeNow += 1; // 200 >= 200 -> fires 2nd progress tell!
          }),
        })
      )
    );
    assertEq(arrOk.status, 200, "arrive multi-chunk text 200");
    assertEq((await host.roomText("arr.txt"))?.toString(), "hello-arrive-chunks", "arrive wrote text to room");
    const upMsgs = parseJsonMsgs(sent).filter((m) => m.type === "uploads");
    assertEq(upMsgs.length, 3, "arrive sends exact 2 progress tells (t=10000, t=10200) + 1 final clear");
  } finally {
    Date.now = origNow;
  }

  // Small arrive binary onto index.html -> addBytes returns !r.ok -> 409 refused!
  const binIdxBytes = new Uint8Array([0xff, 0xfe, 0x00, 0x01]);
  const binIdxHash = await sha256Hex(binIdxBytes);
  await Effect.runPromise(
    host.write({ "index.html": { hash: binIdxHash, size: binIdxBytes.length, at: 1 } }, [], { login: "ada" }, writerAda)
  );
  const arrSmallIdxRef = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${binIdxHash}`, {
        method: "PUT",
        headers: { "content-length": String(binIdxBytes.length) },
        body: binIdxBytes,
      })
    )
  );
  assertEq(arrSmallIdxRef.status, 409, "arrive small binary onto index.html 409");

  // Big dedup arrive cancels unread stream body!
  await stepWaits(storage, {
    on: "write",
    files: { "big-dedup-cancel.bin": { hash: BIG_BIN_HASH, size: BIG_BIN.length } },
    by: writerAda,
    now: Date.now(),
  });
  let bigDedupCancel = false;
  const arrBigDedupCancel = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${BIG_BIN_HASH}`, {
        method: "PUT",
        headers: { "content-length": String(BIG_BIN.length) },
        body: chunkedStream([BIG_BIN], undefined, () => {
          bigDedupCancel = true;
        }),
      })
    )
  );
  assertEq(arrBigDedupCancel.status, 200, "arrive big dedup 200");
  assertEq(bigDedupCancel, true, "arrive big dedup cancels body");

  // Mid-stream revocation (403), mid-stream cancel via unwait (409 "waits no more"), and big stream bad bytes (400) + big dedup wrong size (400)
  const midBytes = enc("mid-stream-revoke");
  const midHash = await sha256Hex(midBytes);
  await Effect.runPromise(
    host.write(
      { "bo-mid.txt": { hash: midHash, size: midBytes.length, at: 1 } },
      [],
      { login: "bo" },
      { who: { login: "bo" }, name: "Bo", origin: "https://example.com" }
    )
  );
  const arrMidRevoke = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${midHash}`, {
        method: "PUT",
        headers: { "content-length": String(midBytes.length) },
        body: chunkedStream([midBytes], async () => {
          boRole = "viewer";
          await Effect.runPromise(
            host.setPermissions([
              { login: "ada", role: "owner" },
              { login: "bo", role: "viewer" },
            ])
          );
        }),
      })
    )
  );
  assertEq(arrMidRevoke.status, 403, "arrive mid-stream revoke 403");
  boRole = "editor";
  await Effect.runPromise(
    host.setPermissions([
      { login: "ada", role: "owner" },
      { login: "bo", role: "editor" },
    ])
  );

  const canBytes = enc("mid-stream-cancel");
  const canHash = await sha256Hex(canBytes);
  await Effect.runPromise(host.write({ "can.txt": { hash: canHash, size: canBytes.length, at: 1 } }, [], { login: "ada" }, writerAda));
  const arrMidCancel = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${canHash}`, {
        method: "PUT",
        headers: { "content-length": String(canBytes.length) },
        body: chunkedStream([canBytes], async () => {
          await unwait(storage, "can.txt");
        }),
      })
    )
  );
  assertEq(arrMidCancel.status, 409, "arrive mid-stream unwait 409");
  assertTrue(((await arrMidCancel.json()) as { error: string }).error.includes("waits no more"), "arrive mid-stream unwait message");

  // Big wait (> TEXT_MAX): wrong bytes -> 400; existing blob with wrong size -> 400
  const bigBadBytes = new Uint8Array(TEXT_MAX + 40);
  bigBadBytes.fill(0x55);
  const bigBadHash = await sha256Hex(bigBadBytes);
  await Effect.runPromise(
    host.write({ "big-bad.bin": { hash: bigBadHash, size: bigBadBytes.length, at: 1 } }, [], { login: "ada" }, writerAda)
  );
  const arrBigBad = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${bigBadHash}`, {
        method: "PUT",
        headers: { "content-length": String(bigBadBytes.length) },
        body: new Uint8Array(bigBadBytes.length), // wrong bytes (all 0s)
      })
    )
  );
  assertEq(arrBigBad.status, 400, "arrive big bad bytes 400");

  // Existing blob in store with size BIG_BIN.length, wait with size BIG_BIN.length + 1 -> 400 (there.size != size)
  await stepWaits(storage, {
    on: "write",
    files: { "big-sizediff.bin": { hash: BIG_BIN_HASH, size: BIG_BIN.length + 1 } },
    by: writerAda,
    now: Date.now(),
  });
  const arrBigSizeDiff = await handleFast(
    host.handle(
      new Request(`https://example.com/api/blobs/${BIG_BIN_HASH}`, {
        method: "PUT",
        headers: { "content-length": String(BIG_BIN.length + 1) },
        body: chunkedStream([]),
      })
    )
  );
  assertEq(arrBigSizeDiff.status, 400, "arrive big existing blob size diff 400");
  await unwait(storage, "big-sizediff.bin");

  // 9. Direct Uploads.putFile error paths (missing doc, bad path, over limit, binary on index, valid text & valid binary)
  const directUploads = new Uploads({
    deps,
    room: async () => null,
    info: async () => null,
    hold: (w) => w,
    touch: async () => {},
    roleOf: async () => "owner",
    tell: () => {},
  });
  let putErr = "";
  try {
    await directUploads.putFile("a.txt", enc("hi"), participantAda);
  } catch (e) {
    putErr = (e as Error).message;
  }
  assertTrue(putErr.includes("no such document"), "putFile missing doc throws");
  let badPutPathErr = "";
  try {
    await directActive.putFile("../bad.txt", enc("hi"), participantAda);
  } catch (e) {
    badPutPathErr = (e as Error).message;
  }
  assertTrue(badPutPathErr.includes("isn't a path"), "putFile bad path throws");
  await seedConflict();
  const pfPartial = await directActive.putFile("conflict.html", enc('<div class="up4">hi</div>'), participantAda);
  assertTrue((pfPartial.unapplied?.length ?? 0) >= 1, "putFile returns unapplied on tag conflict");

  const opPut = async (path: string, b64: string) =>
    handleFast(
      host.handle(
        new Request("https://example.com/api/operations/write", {
          method: "POST",
          headers: { ...adaHdrs, "content-type": "application/json" },
          body: JSON.stringify({ path, content_base64: b64 }),
        })
      )
    );
  const pfBad = await opPut("../escape.txt", Buffer.from("x").toString("base64"));
  assertEq(pfBad.status, 400, "putFile bad path 400");
  const pfFolder = await opPut("dir", Buffer.from("x").toString("base64"));
  assertEq(pfFolder.status, 400, "putFile over folder 400");
  const pfBinIdx = await opPut("index.html", Buffer.from([0xff, 0xfe]).toString("base64"));
  assertEq(pfBinIdx.status, 400, "putFile binary on index 400");
  const pfBinOk = await opPut("via-op.png", Buffer.from([1, 2, 3]).toString("base64"));
  assertEq(pfBinOk.status, 200, "putFile binary ok 200");
}
