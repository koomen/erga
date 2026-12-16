// Oracles for DocumentHost, Uploads, and HTTP API (`document/api/{uploads,host,http}.ts`).
// Owned modules: document/api/uploads.ts, document/api/host.ts, document/api/http.ts.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { MSG_SYNC, docMessage, roomMessage, writeUpdate } from "../../../contracts/room/yjs.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import { failed, relativeUrl } from "../../../document/api/http.ts";
import { isArrival, isUpload, unwait, uploadsNow } from "../../../document/api/uploads.ts";
import type { DocumentDeps, DocumentDirectory } from "../../../document/life/document.ts";
import { DocSet, TEXT_MAX, textAt } from "../../../document/model/content.ts";
import type { Sockets, Tab, TabSocket } from "../../../document/room/participants.ts";
import { type BlobRef } from "../../../document/store/blobs.ts";
import { KEYS } from "../../../document/store/storage.ts";
import { sha256Hex } from "../../../shared/bytes.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, differs, pass, scheduleFrom, violation, type OracleTarget } from "../index.ts";
import { FILES_CASES, FILES_CASE_NAMES, driveFiles, type FilesCase } from "./files-write.ts";
import "./room-host-protocol.ts";
import "./room-http-protocol.ts";
import "./room-uploads-protocol.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const BIG_HTML = enc(`<p>${"x".repeat(TEXT_MAX + 100)}</p>`);
const JP_TEXT = "あ".repeat(700_000); // 700k UTF-16 <= TEXT_MAX, 2.1MB UTF-8 > TEXT_MAX
const REAL_BIN = new Uint8Array(TEXT_MAX + 100);
REAL_BIN.fill(0x5a);
const REAL_BIN_HASH = await sha256Hex(REAL_BIN);
const STREAM_BIN = new Uint8Array(TEXT_MAX + 64);
STREAM_BIN.fill(0x3c);
const STREAM_BIN_HASH = await sha256Hex(STREAM_BIN);

function makeHostDeps(
  storage: MemoryStorage,
  blobs: MemoryBlobs | undefined,
  opts: {
    maxFileMb?: number;
    maxProjectGb?: number;
    perms?: { login: string; role: "owner" | "editor" | "viewer" }[];
    render?: DocumentDeps["render"];
    onViewChanged?: (id: string) => void;
    onPagesChanged?: (pages: number) => void;
  } = {}
): DocumentDeps {
  let row = {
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
  const perms = opts.perms ?? [{ login: "ada", role: "owner" }];
  const directory: DocumentDirectory = {
    get: async () => row,
    rename: async (_id, patch) => {
      row = { ...row, ...(patch.title != null ? { title: patch.title, titleSet: Boolean(patch.title) } : {}) };
      return { doc: row };
    },
    add: async () => ({ doc: row }),
    edited: async () => ({ doc: row, renamed: false }),
    setPages: async (_id, pages) => opts.onPagesChanged?.(pages),
    setExpires: async () => {},
    keep: async () => {},
    remove: async () => {},
    decide: async (who, doc, list) =>
      who ? (list.find((p) => p.login === who.login)?.role ?? (who.login === doc.owner ? "owner" : null)) : null,
    permissions: async () => perms,
    activity: { add: async () => {}, mergeFellBack: async () => {} },
    config: {
      get: async (k) =>
        k === "delete_docs_after_hours"
          ? 1
          : k === "max_file_mb"
            ? (opts.maxFileMb ?? 100)
            : k === "max_project_gb"
              ? (opts.maxProjectGb ?? 5)
              : null,
    },
  };
  return {
    storage,
    reanchor: () => {},
    blobs,
    directory,
    tabs: { count: () => 0, closeAll: () => {} },
    sandbox: async () => {
      throw new Error("no sandbox");
    },
    ...(opts.render ? { render: opts.render } : {}),
    ...(opts.onViewChanged ? { viewChanged: opts.onViewChanged } : {}),
    descriptionKey: async () => "",
    sites: { forget: async () => {} },
    timing: { idleMs: 60_000, maxMs: 300_000, writeDelay: 60_000, fileDelay: 60_000 },
    background: () => {},
    log: () => {},
  };
}

const HostHttpPlanSchema = Schema.Struct({
  relFrom: Schema.Literals(["blog", "blog/", "a/b/c", "a/b/"]),
  relTo: Schema.Literals(["blog.html", "blog/index.html", "a/b/d.html", "index.html"]),
  forgedLen: Schema.Literals([TEXT_MAX + 1, TEXT_MAX + 200]),
});
type HostHttpPlan = typeof HostHttpPlanSchema.Type;

function modelRelativeUrl(from: string, to: string): string {
  const dir = from.split("/").filter(Boolean);
  if (!from.endsWith("/")) dir.pop();
  const target = to.split("/");
  let k = 0;
  while (k < dir.length && k < target.length - 1 && dir[k] === target[k]) k++;
  return "../".repeat(dir.length - k) + target.slice(k).map(encodeURIComponent).join("/");
}

const realHostHttpTarget: OracleTarget<HostHttpPlan> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const storage = new MemoryStorage();
    const blobs = new MemoryBlobs();
    const socks = new Map<TabSocket, Tab>();
    const sent: unknown[] = [];
    const sockets: Sockets<TabSocket> = {
      all: () => [...socks.keys()],
      tabOf: (s) => socks.get(s) ?? null,
      keep: (s, t) => void socks.set(s, t),
    };
    let viewChangedCalls = 0;
    let lastPageCount = 0;
    const host = new DocumentHost(
      makeHostDeps(storage, blobs, {
        onViewChanged: () => viewChangedCalls++,
        onPagesChanged: (n) => (lastPageCount = n),
        render: async () => ({ errors: [], value: "2" }),
      }),
      sockets
    );

    const adaHdrs = {
      [DOC_HEADERS.who]: JSON.stringify({ login: "ada" }),
      [DOC_HEADERS.person]: JSON.stringify({ id: "ada", name: "Ada" }),
    };
    const passHdr = { [DOC_HEADERS.checked]: "files" };

    // Missing-doc paths before create()
    const missingView = await Effect.runPromise(host.view({ login: "ada" }, { page: "" }));
    const missingSnap = await Effect.runPromise(host.snapshot());
    const missingPaths = await Effect.runPromise(host.paths());
    const missingText = await host.roomText("index.html");
    const missingCall = await Effect.runPromise(host.call((c) => c.tree()));
    const missingReq = await Effect.runPromise(host.handle(new Request("https://example.com/api/doc", { headers: adaHdrs })));

    // An invalid reference must never become stored bytes, even on creation.
    const invalid = await Effect.runPromise(
      Effect.result(
        host.create(
          "ada",
          "doc1",
          {
            "index.html": "ok",
            "bad.bin": { hash: "a".repeat(64), size: 0.5, at: 1 },
          },
          "index.html",
          { expires: null }
        )
      )
    );
    if (invalid._tag !== "Failure" || invalid.failure._tag !== "StoreError" || (await storage.get(KEYS.meta)))
      throw new Error("creation must reject malformed blob references before saving");

    // A: Closed-room clean URL for >2MB HTML blob matches open room, plus HEAD /doc/, blobPointer, missing /doc/nope
    await Effect.runPromise(
      host.create(
        "ada",
        "doc1",
        { "index.html": "<p>before</p>", "big.html": BIG_HTML, "pic.png": new Uint8Array([1, 2, 3]) },
        "index.html",
        {
          expires: null,
        }
      )
    );
    const closedRootHead = await Effect.runPromise(
      host.handle(new Request("https://example.com/doc/", { method: "HEAD", headers: passHdr }))
    );
    const closedClean = await Effect.runPromise(host.handle(new Request("https://example.com/doc/big?x=1", { headers: passHdr })));
    const closedBlobPtr = await Effect.runPromise(host.handle(new Request("https://example.com/doc/pic.png", { headers: passHdr })));
    const closed404 = await Effect.runPromise(host.handle(new Request("https://example.com/doc/missing-page", { headers: passHdr })));
    const unauthView = await Effect.runPromise(host.view({ login: "stranger" }, { page: "" }));
    const anyoneView = await Effect.runPromise(host.view(null, { page: "", anyone: true }));
    const viewedGreet = await Effect.runPromise(host.viewed());

    // The first upload is still reading when an unedited document expires. The alarm must give it another hour.
    const head = blobs.head.bind(blobs);
    blobs.head = async (hash) => {
      if (hash === REAL_BIN_HASH) {
        await Effect.runPromise(host.wake());
        if (!(await storage.getAlarm())) throw new Error("expiry did not defer for a pending upload");
      }
      return head(hash);
    };
    try {
      await blobs.put(REAL_BIN_HASH, REAL_BIN, REAL_BIN.length);
      const held = await Effect.runPromise(
        host.handle(
          new Request("https://example.com/api/files/held.bin", {
            method: "PUT",
            headers: { ...adaHdrs, "content-length": String(REAL_BIN.length + 1), "x-erga-sha256": REAL_BIN_HASH },
          })
        )
      );
      if (held.status !== 400 || !(await storage.getAlarm())) throw new Error("upload not held through the blob lookup");
    } finally {
      blobs.head = head;
      await storage.deleteAlarm();
    }

    // B: Uploads.write multi-byte >2MB UTF-8 string stored as blob, remove index refused, remove existing works, binary index refused
    const jpRes = await Effect.runPromise(
      host.write({ "jp.html": JP_TEXT, "index.html": new Uint8Array([0xff, 0x00]), "kill.txt": "bye" }, ["index.html"], { login: "ada" })
    );
    const rmRes = await Effect.runPromise(host.write({}, ["kill.txt"], { login: "ada" }));

    // C: PUT /api/files rejects forged Content-Length against existing blob size, accepts matching existing blob & new streaming blob, rejects oversized without hash / wrong body size / viewer 403 / folder collision
    await blobs.put(REAL_BIN_HASH, REAL_BIN, REAL_BIN.length);
    const unsafe = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/unsafe.bin", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": String(Number.MAX_SAFE_INTEGER + 1) },
        })
      )
    );
    if (unsafe.status !== 411) throw new Error("unsafe byte count was not rejected as an invalid length");
    const forgedRes = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/forged.bin", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": String(plan.forgedLen), "x-erga-sha256": REAL_BIN_HASH },
        })
      )
    );
    const forgedRef = await storage.get<BlobRef>(KEYS.ref + "forged.bin");
    const dedupStreamRes = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/dedup.bin", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": String(REAL_BIN.length), "x-erga-sha256": REAL_BIN_HASH },
        })
      )
    );
    const newStreamRes = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/streamed.bin", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": String(STREAM_BIN.length), "x-erga-sha256": STREAM_BIN_HASH },
          body: STREAM_BIN,
        })
      )
    );
    const badStreamIndex = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/index.html", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": String(REAL_BIN.length), "x-erga-sha256": REAL_BIN_HASH },
        })
      )
    );
    const overBufferNoHash = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/huge.bin", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": String(30 * 1_000_000) },
        })
      )
    );
    const mismatchBodyLen = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/short.txt", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": "10" },
          body: "short",
        })
      )
    );
    const indexBinPut = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/index.html", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": "2" },
          body: new Uint8Array([0xff, 0xfe]),
        })
      )
    );

    // Open-room clean URL for big.html
    const openClean = await Effect.runPromise(host.handle(new Request("https://example.com/doc/big", { headers: passHdr })));

    // D: POST /api/turn-done cuts a version after bridge Yjs WebSocket edit + setTitle + treeOp + hello + operations
    const opened = (await Effect.runPromise(
      host.admit(
        new Request("https://example.com/api/doc", {
          headers: { [DOC_HEADERS.person]: JSON.stringify({ id: "ada", name: "Ada" }), [DOC_HEADERS.access]: "edit" },
        })
      )
    ))!;
    const ws: TabSocket = { send: (m) => sent.push(m), close: () => {} };
    const tab: Tab = {
      id: "bridge-1",
      readOnly: false,
      epoch: opened.room.epoch,
      person: { id: "ada", name: "Ada" },
      via: "a shared agent (Bridge)",
      events: true,
    };
    socks.set(ws, tab);
    host.participants.join(ws);
    const tabDoc = new DocSet();
    for (const [key, d] of opened.room.doc.all()) Y.applyUpdate(tabDoc.doc(key) ?? tabDoc.textDoc(key), Y.encodeStateAsUpdate(d));
    // (The page's text, in its doc: a split document's, under its key.)
    const page = textAt(tabDoc, "index.html")!;
    const sv = Y.encodeStateVector(page.doc!);
    tabDoc.transact(() => page.insert(3, "bridge "));
    await Effect.runPromise(
      host.participants.message(
        ws,
        docMessage(
          tabDoc.key(page.doc!)!,
          roomMessage(MSG_SYNC, (e) => writeUpdate(e, Y.encodeStateAsUpdate(page.doc!, sv)))
        )
      )
    );
    const beforeVer = (await Effect.runPromise(host.versionsState()))!.current.n;
    const td = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/turn-done", {
          method: "POST",
          headers: { ...adaHdrs, [DOC_HEADERS.via]: JSON.stringify("a shared agent (Bridge)") },
        })
      )
    );
    const afterState = (await Effect.runPromise(host.versionsState()))!;

    // Title rename & tree operations & calls
    const titleOk = await opened.setTitle("Renamed Doc");
    const hello = await opened.hello({ id: "ada", name: "Ada" }, true);
    const mkdirRes = await Effect.runPromise(host.call((c) => c.treeOp({ op: "new_folder", path: "sub" }, { login: "ada" })));
    const overFolderPut = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/sub", { method: "PUT", headers: { ...adaHdrs, "content-length": "1" }, body: "a" })
      )
    );
    const insideFilePut = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/index.html/child.txt", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": "1" },
          body: "a",
        })
      )
    );
    const opReadRes = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/operations/read", {
          method: "POST",
          headers: { ...adaHdrs, "content-type": "application/json" },
          body: JSON.stringify({ path: "index.html" }),
        })
      )
    );
    const opWriteB64Res = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/operations/write", {
          method: "POST",
          headers: { ...adaHdrs, "content-type": "application/json" },
          body: JSON.stringify({ path: "from-op.bin", content_base64: btoa("abc") }),
        })
      )
    );
    const opUnknownRes = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/operations/no_such_op", {
          method: "POST",
          headers: { ...adaHdrs, "content-type": "application/json" },
          body: JSON.stringify({}),
        })
      )
    );
    const opRenderRes = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/operations/eval_in_page", {
          method: "POST",
          headers: { ...adaHdrs, "content-type": "application/json" },
          body: JSON.stringify({ path: "index.html", expression: "1+1" }),
        })
      )
    );
    const filesList = await Effect.runPromise(host.call((c) => c.files()));
    const treeState = await Effect.runPromise(host.call((c) => c.tree()));
    const opOpenRes = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/operations/open_page", {
          method: "POST",
          headers: { ...adaHdrs, "content-type": "application/json" },
          body: JSON.stringify({ path: "index.html" }),
        })
      )
    );

    // E: HTTP & Uploads error/arrival/unwait/size-limit/host checks
    const rel = relativeUrl(plan.relFrom, plan.relTo);
    const badStatus = failed({ _tag: "SchemaError", message: "bad" }).status;
    const errStatus = failed(new Error("boom")).status;
    const storedGet = await Effect.runPromise(host.handle(new Request("https://example.com/api/stored/index.html", { headers: adaHdrs })));
    const storedMissing = await Effect.runPromise(
      host.handle(new Request("https://example.com/api/stored/missing.html", { headers: adaHdrs }))
    );
    const badPathPut = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/.hidden", { method: "PUT", headers: { ...adaHdrs, "content-length": "1" }, body: "x" })
      )
    );
    const missingLenPut = await Effect.runPromise(
      host.handle(new Request("https://example.com/api/files/small.txt", { method: "PUT", headers: adaHdrs, body: "x" }))
    );
    const smallPut = await Effect.runPromise(
      host.handle(
        new Request("https://example.com/api/files/small.txt", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": "5" },
          body: "hello",
        })
      )
    );
    // Two-step wait + wrong Content-Length + wrong hash + oversized body + valid PUT /api/blobs/<hash> arrival + unwait
    const arriveBytes = enc("arrived-data");
    const arriveHash = await sha256Hex(arriveBytes);
    const noWaitRes = await Effect.runPromise(
      host.handle(
        new Request(`https://example.com/api/blobs/${arriveHash}`, {
          method: "PUT",
          headers: { "content-length": String(arriveBytes.length) },
          body: arriveBytes,
        })
      )
    );
    const waitRes = await Effect.runPromise(
      host.write(
        {
          "arrived.txt": { hash: arriveHash, size: arriveBytes.length, at: 1 },
          "cancel.txt": { hash: arriveHash, size: arriveBytes.length, at: 1 },
        },
        [],
        { login: "ada" },
        { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
      )
    );
    const pendingBeforeUnwait = await uploadsNow(storage);
    const unwaitedTrue = await unwait(storage, "cancel.txt");
    const unwaitedFalse = await unwait(storage, "cancel.txt");
    const wrongSizeArrive = await Effect.runPromise(
      host.handle(
        new Request(`https://example.com/api/blobs/${arriveHash}`, {
          method: "PUT",
          headers: { "content-length": "999" },
          body: arriveBytes,
        })
      )
    );
    const wrongBytesArrive = await Effect.runPromise(
      host.handle(
        new Request(`https://example.com/api/blobs/${arriveHash}`, {
          method: "PUT",
          headers: { "content-length": String(arriveBytes.length) },
          body: enc("XXXXXXXXXXXX"),
        })
      )
    );
    const oversizedBodyArrive = await Effect.runPromise(
      host.handle(
        new Request(`https://example.com/api/blobs/${arriveHash}`, {
          method: "PUT",
          headers: { "content-length": String(arriveBytes.length) },
          body: enc("arrived-data-EXTRA"),
        })
      )
    );
    const arriveRes = await Effect.runPromise(
      host.handle(
        new Request(`https://example.com/api/blobs/${arriveHash}`, {
          method: "PUT",
          headers: { "content-length": String(arriveBytes.length) },
          body: arriveBytes,
        })
      )
    );
    // Test viewer 403 on PUT /api/files and max_file_mb 413 on tight host
    const tightHost = new DocumentHost(
      makeHostDeps(new MemoryStorage(), new MemoryBlobs(), {
        maxFileMb: 0.00001,
        perms: [
          { login: "ada", role: "owner" },
          { login: "bo", role: "viewer" },
        ],
      })
    );
    await Effect.runPromise(tightHost.create("ada", "doc1", { "index.html": "<p>ok</p>" }, "index.html", { expires: null }));
    const viewerPut403 = await Effect.runPromise(
      tightHost.handle(
        new Request("https://example.com/api/files/a.txt", {
          method: "PUT",
          headers: {
            [DOC_HEADERS.who]: JSON.stringify({ login: "bo" }),
            [DOC_HEADERS.person]: JSON.stringify({ id: "bo", name: "Bo" }),
            "content-length": "1",
          },
          body: "a",
        })
      )
    );
    const limitPut413 = await Effect.runPromise(
      tightHost.handle(
        new Request("https://example.com/api/files/too-big.txt", {
          method: "PUT",
          headers: { ...adaHdrs, "content-length": "100" },
          body: "x".repeat(100),
        })
      )
    );

    // Host convenience accessors
    const hostPaths = await Effect.runPromise(host.paths());
    const snap = await Effect.runPromise(host.snapshot());
    const viewAns = await Effect.runPromise(host.view({ login: "ada" }, { page: "" }));
    const roomIdxText = await host.roomText("index.html");
    const ver1 = await Effect.runPromise(host.version(1));
    const ver1File = await Effect.runPromise(host.versionFile(1, "index.html"));
    const curFiles = await Effect.runPromise(host.currentFiles());
    const roleAda = await Effect.runPromise(host.roleOf({ login: "ada" }));
    await Effect.runPromise(
      host.setPermissions([
        { login: "ada", role: "owner" },
        { login: "bo", role: "viewer" },
      ])
    );
    const roleBo = await Effect.runPromise(host.roleOf({ login: "bo" }));
    await Effect.runPromise(host.flush());

    const isPredicatesOk =
      isUpload(new Request("https://example.com/api/files/a.txt", { method: "PUT" })) &&
      !isUpload(new Request("https://example.com/api/files/a.txt", { method: "GET" })) &&
      isArrival(new Request(`https://example.com/api/blobs/${arriveHash}`, { method: "PUT" })) &&
      !isArrival(new Request("https://example.com/api/blobs/not-a-hash", { method: "PUT" }));

    observe("out", {
      closedCleanStatus: closedClean.status,
      openCleanStatus: openClean.status,
      jpWritten:
        jpRes.written.includes("jp.html") &&
        jpRes.written.includes("kill.txt") &&
        jpRes.refused.length === 2 &&
        rmRes.removed.includes("kill.txt"),
      forgedRejected:
        forgedRes.status === 400 &&
        forgedRef === undefined &&
        dedupStreamRes.status === 200 &&
        newStreamRes.status === 200 &&
        badStreamIndex.status === 409 &&
        overBufferNoHash.status === 400 &&
        mismatchBodyLen.status === 400 &&
        indexBinPut.status === 409,
      turnDoneCutVersion: td.status === 200 && afterState.current.n > beforeVer && !afterState.pending,
      relMatches: rel === modelRelativeUrl(plan.relFrom, plan.relTo),
      failedStatuses: [badStatus, errStatus],
      missingDocOk:
        missingView === null &&
        missingSnap === null &&
        missingPaths.length === 0 &&
        missingText === null &&
        missingCall === null &&
        missingReq.status === 404,
      closedDocOk:
        closedRootHead.status === 200 &&
        closedClean.headers.get("Location")?.includes("?x=1") === true &&
        closedBlobPtr.status === 200 &&
        closed404.status === 404 &&
        unauthView?.role === null &&
        unauthView?.ver === undefined &&
        anyoneView?.file === "index.html" &&
        viewedGreet != null,
      opsOk: {
        title: titleOk && hello.info.docName?.title === "Renamed Doc",
        mkdir: mkdirRes?.ok === true && Boolean(filesList?.folders.includes("sub")) && Boolean(treeState?.entries.length),
        overFolder: overFolderPut.status,
        insideFile: insideFilePut.status,
        read: opReadRes.status,
        writeB64: opWriteB64Res.status,
        unknown: opUnknownRes.status,
        render: opRenderRes.status,
        open: opOpenRes.status,
      },
      storedGetOk:
        storedGet.status === 200 &&
        storedMissing.status === 404 &&
        badPathPut.status === 400 &&
        missingLenPut.status === 411 &&
        smallPut.status === 200 &&
        noWaitRes.status === 404 &&
        waitRes.waiting?.includes("arrived.txt") === true &&
        Object.keys(pendingBeforeUnwait.files).length === 2 &&
        unwaitedTrue &&
        !unwaitedFalse &&
        wrongSizeArrive.status === 400 &&
        wrongBytesArrive.status === 400 &&
        oversizedBodyArrive.status === 400 &&
        arriveRes.status === 200 &&
        viewerPut403.status === 403 &&
        limitPut413.status === 413,
      hostAccessorsOk:
        hostPaths.includes("arrived.txt") &&
        snap?.files["small.txt"] === "hello" &&
        viewAns?.file === "index.html" &&
        roomIdxText?.toString().includes("bridge") === true &&
        ver1?.n === 1 &&
        ver1File != null &&
        curFiles?.index === "index.html" &&
        roleAda === "owner" &&
        roleBo === "viewer" &&
        lastPageCount >= 1 &&
        viewChangedCalls >= 1 &&
        sent.length > 0 &&
        isPredicatesOk,
    });
  },
};

defineOracle<
  HostHttpPlan,
  HostHttpPlan,
  {
    closedCleanStatus: number;
    openCleanStatus: number;
    jpWritten: boolean;
    forgedRejected: boolean;
    turnDoneCutVersion: boolean;
    relMatches: boolean;
    failedStatuses: [number, number];
    missingDocOk: boolean;
    closedDocOk: boolean;
    opsOk: Record<string, number | boolean>;
    storedGetOk: boolean;
    hostAccessorsOk: boolean;
  }
>({
  id: "room.uploads-host-and-http",
  owns: ["document/api/uploads.ts", "document/api/host.ts", "document/api/http.ts"],
  law: {
    id: "room.uploads-host-and-http",
    statement:
      "DocumentHost, Uploads, and HTTP enforce closed/open clean URLs, UTF-8 byte limits, admin file/project limits, streaming sha-256 verification, two-step blob arrival & unwait, turn-done version cuts, titles, tree ops, and operations routing.",
    authority: "document/api/{uploads,host,http}.ts",
  },
  arbitrary: Arbitrary.schema(HostHttpPlanSchema),
  histories: {
    fixedSeeds: [0],
    runs: 2,
    fixed: [{ name: "host-uploads-and-turn-done", history: { relFrom: "blog/", relTo: "blog/index.html", forgedLen: TEXT_MAX + 1 } }],
  },
  targets: [realHostHttpTarget],
  model: () => ({
    closedCleanStatus: 302,
    openCleanStatus: 302,
    jpWritten: true,
    forgedRejected: true,
    turnDoneCutVersion: true,
    relMatches: true,
    failedStatuses: [400, 500],
    missingDocOk: true,
    closedDocOk: true,
    opsOk: { title: true, mkdir: true, overFolder: 409, insideFile: 409, read: 200, writeB64: 200, unknown: 404, render: 200, open: 200 },
    storedGetOk: true,
    hostAccessorsOk: true,
  }),
  check: (_p, trace, expected) => {
    const got = trace.find((o) => o.checkpoint === "out")?.value;
    if (!got) return violation("room.uploads-host-and-http", "out", "missing observation");
    return differs("room.uploads-host-and-http", "out", got, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-forged-content-length-accepted",
      law: "room.uploads-host-and-http",
      history: "host-uploads-and-turn-done",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as object), forgedRejected: false } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// 2. Uploads two-step arrival races (`scheduleFrom`) & limits
// ============================================================================

const ArriveRaceSchema = Schema.Struct({
  race: Schema.Literals(["concurrent-same-hash-write", "revoke-during-stream", "folder-during-stream", "unwait-during-stream"]),
  choices: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))).check(Schema.isMinLength(2), Schema.isMaxLength(4)),
});
type ArriveRace = typeof ArriveRaceSchema.Type;

const realArriveRaceTarget: OracleTarget<ArriveRace> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const storage = new MemoryStorage();
    const blobs = new MemoryBlobs();
    let perms: { login: string; role: "owner" | "editor" | "viewer" }[] = [
      { login: "ada", role: "owner" },
      { login: "bo", role: "editor" },
    ];
    const deps = makeHostDeps(storage, blobs, { perms });
    const dir = deps.directory;
    deps.directory = { ...dir, permissions: async () => perms };
    const host = new DocumentHost(deps);
    await Effect.runPromise(host.create("ada", "doc1", { "index.html": "<p>ok</p>" }, "index.html", { expires: null }));

    const part1 = enc("chunk-one-");
    const part2 = enc("chunk-two!");
    const full = new Uint8Array(part1.length + part2.length);
    full.set(part1, 0);
    full.set(part2, part1.length);
    const hash = await sha256Hex(full);

    await Effect.runPromise(
      host.write(
        { "a.txt": { hash, size: full.length, at: 1 } },
        [],
        { login: "bo" },
        { who: { login: "bo" }, name: "Bo", origin: "https://example.com" }
      )
    );

    const sched = scheduleFrom(plan.choices);
    let midDone = false;
    const triggerMid = async () => {
      if (midDone) return;
      midDone = true;
      if (plan.race === "concurrent-same-hash-write") {
        await Effect.runPromise(
          host.write(
            { "b.txt": { hash, size: full.length, at: 2 } },
            [],
            { login: "ada" },
            { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
          )
        );
      } else if (plan.race === "revoke-during-stream") {
        perms = [
          { login: "ada", role: "owner" },
          { login: "bo", role: "viewer" },
        ];
        await Effect.runPromise(host.setPermissions(perms));
      } else if (plan.race === "folder-during-stream") {
        await Effect.runPromise(host.call((c) => c.treeOp({ op: "new_folder", path: "a.txt" }, { login: "ada" })));
      } else {
        await unwait(storage, "a.txt");
      }
    };

    // Deterministic streaming body: emits chunk 1, yields to scheduled concurrent event, then emits chunk 2.
    let stepIdx = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (stepIdx === 0) {
          stepIdx = 1;
          controller.enqueue(part1);
          return;
        }
        if (stepIdx === 1) {
          stepIdx = 2;
          await sched.schedule(triggerMid(), "mid-race", "race");
          await sched.schedule(Promise.resolve(), "chunk-2", "stream");
          controller.enqueue(part2);
          controller.close();
        }
      },
    });

    const arrivePromise = Effect.runPromise(
      host.handle(
        new Request(`https://example.com/api/blobs/${hash}`, {
          method: "PUT",
          headers: { "content-length": String(full.length) },
          body,
        })
      )
    );
    await sched.waitIdle();
    const res = await arrivePromise;
    const json = (await res.json()) as { ok: boolean; written?: string[] };
    const snap = (await Effect.runPromise(host.snapshot()))!;
    const aIsFile = snap.files["a.txt"] === "chunk-one-chunk-two!";
    const bIsFile = snap.files["b.txt"] === "chunk-one-chunk-two!";
    const pending = await uploadsNow(storage);

    observe("out", {
      status: res.status,
      ok: json.ok,
      aIsFile,
      bIsFile,
      pendingCount: Object.keys(pending.files).length,
    });
  },
};

defineOracle<ArriveRace, ArriveRace, Record<string, unknown>>({
  id: "room.uploads-arrive-races",
  owns: ["document/api/uploads.ts"],
  law: {
    id: "room.uploads-arrive-races",
    statement:
      "In-flight PUT /api/blobs/<hash> satisfies concurrently added waits for the same hash instead of silently dropping them, and re-enforces edit revocation, folder collisions, and unwait cancellations before committing.",
    authority: "document/api/uploads.ts",
  },
  arbitrary: Arbitrary.schema(ArriveRaceSchema),
  histories: {
    fixedSeeds: [0],
    runs: 8,
    fixed: [
      { name: "concurrent-same-hash-write", history: { race: "concurrent-same-hash-write", choices: [0, 1] } },
      { name: "revoke-during-stream", history: { race: "revoke-during-stream", choices: [0, 1] } },
      { name: "folder-during-stream", history: { race: "folder-during-stream", choices: [0, 1] } },
      { name: "unwait-during-stream", history: { race: "unwait-during-stream", choices: [0, 1] } },
    ],
  },
  targets: [realArriveRaceTarget],
  model: (plan) =>
    plan.race === "concurrent-same-hash-write"
      ? { status: 200, ok: true, aIsFile: true, bIsFile: true, pendingCount: 0 }
      : plan.race === "revoke-during-stream"
        ? { status: 403, ok: false, aIsFile: false, bIsFile: false, pendingCount: 0 }
        : { status: 409, ok: false, aIsFile: false, bIsFile: false, pendingCount: 0 },
  check: (_p, trace, expected) => {
    const got = trace.find((o) => o.checkpoint === "out")?.value;
    if (!got) return violation("room.uploads-arrive-races", "out", "missing observation");
    return differs("room.uploads-arrive-races", "out", got, expected) ?? pass;
  },
  calibrations: [
    {
      name: "catches-dropped-concurrent-wait",
      law: "room.uploads-arrive-races",
      history: "concurrent-same-hash-write",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "out" ? { ...o, value: { ...(o.value as object), bIsFile: false } } : o)),
    },
  ],
  determinism: true,
});

defineOracle<{ name: FilesCase }, { name: FilesCase }, { text: string; written: string[]; refused: number }>({
  id: "room.uploads-agent-files-beside-typing",
  owns: ["document/api/uploads.ts"],
  law: {
    id: "room.uploads-agent-files-beside-typing",
    statement:
      "Files that an agent writes whole: a text file that the agent has read is changed from the text that it saw, as its write of one file is, so what a person typed since stays, one time; a file that the agent never read, and a person's own file, take the place of the text.",
    authority: "document/api/uploads.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({ name: Schema.Literals(FILES_CASE_NAMES) })),
  histories: { fixedSeeds: [0], runs: 3, fixed: FILES_CASE_NAMES.map((name) => ({ name, history: { name } })) },
  targets: [{ name: "real", kind: "real", drive: async (h, observe) => observe("files", await driveFiles(h.name)) }],
  model: (h) => ({ text: FILES_CASES[h.name].text, written: FILES_CASES[h.name].writes.map(() => "index.html"), refused: 0 }),
  check: (_p, trace, expected) =>
    differs("room.uploads-agent-files-beside-typing", "files", trace.find((o) => o.checkpoint === "files")?.value, expected) ?? pass,
});
