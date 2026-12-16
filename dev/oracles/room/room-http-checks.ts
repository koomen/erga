// Deep checks for document/api/http.ts (makeHttp, failed, relativeUrl, live ranking, work API, /api/start, /api/stored, /doc/).

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Y from "yjs";
import { DOC_HEADERS, type Hello } from "../../../contracts/http/document.ts";
import { applyStart, decodeStart, writeVectors } from "../../../contracts/room/socket.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import { failed, makeHttp, relativeUrl, type HostOptions } from "../../../document/api/http.ts";
import { DocSet, hasFile } from "../../../document/model/content.ts";
import { NameError, type Naming } from "../../../document/model/names.ts";
import { Participants, type TabSocket } from "../../../document/room/participants.ts";
import { digest, Room } from "../../../document/room/room.ts";
import { FileStore, KEYS, StateStore, StoreError, stateStoreOf } from "../../../document/store/storage.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import {
  adaHdrs,
  agentHdrs,
  assertEq,
  assertTrue,
  boHdrs,
  enc,
  handleFast,
  makeRichDeps,
  makeSockets,
  parseJsonMsgs,
} from "./room-http-harness.ts";

/** Captures long Effect timeouts (>= 1000ms) so live() timeout paths fire deterministically with zero real waits. */
async function withManualLongTimeouts<T>(fn: (fire: () => void) => Promise<T>): Promise<T> {
  const orig = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  const held = new Map<number, () => void>();
  let nextId = 900_000;
  const wrapped = ((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (typeof ms === "number" && ms >= 1000) {
      const id = ++nextId;
      held.set(id, () => cb(...args));
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return orig(cb, ms, ...args);
  }) as unknown as typeof setTimeout;
  Object.assign(wrapped, orig);
  const wrappedClear = ((id: unknown) => {
    if (typeof id === "number" && held.delete(id)) return;
    origClear(id as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout;
  globalThis.setTimeout = wrapped;
  globalThis.clearTimeout = wrappedClear;
  try {
    return await fn(() => {
      const cbs = [...held.values()];
      held.clear();
      for (const cb of cbs) cb();
    });
  } finally {
    globalThis.setTimeout = orig;
    globalThis.clearTimeout = origClear;
  }
}

/** Checks failed(), relativeUrl(), direct makeHttp options, and edge cases in document/api/http.ts. */
async function checkDirectHttpHelpers(): Promise<void> {
  // 1. failed() mapping: SchemaError -> 400, RequestParseError -> 400, Error -> 500, non-Error -> 500
  const fSchema = failed({ _tag: "SchemaError", message: "bad schema" });
  const fParse = failed({ reason: { _tag: "RequestParseError" }, message: "bad parse" });
  const fErr = failed(new Error("boom"));
  const fRaw = failed("raw-boom");
  const webOf = async (r: ReturnType<typeof failed>) => {
    const w = HttpServerResponseToWeb(r);
    return { status: w.status, text: await w.text() };
  };
  assertEq(await webOf(fSchema), { status: 400, text: "bad schema" }, "failed SchemaError");
  assertEq(await webOf(fParse), { status: 400, text: "bad parse" }, "failed RequestParseError");
  assertEq(await webOf(fErr), { status: 500, text: "boom" }, "failed Error");
  assertEq(await webOf(fRaw), { status: 500, text: "raw-boom" }, "failed raw");

  // 2. relativeUrl()
  assertEq(relativeUrl("blog", "blog/index.html"), "blog/index.html", "relUrl blog");
  assertEq(relativeUrl("blog/", "blog/index.html"), "index.html", "relUrl blog/");
  assertEq(relativeUrl("a/b/c", "a/d/e.html"), "../d/e.html", "relUrl parent");
  assertEq(relativeUrl("a/b/c/", "a/d/e.html"), "../../d/e.html", "relUrl parent slash");
  assertEq(relativeUrl("a/b/", "a/b/my file.html"), "my%20file.html", "relUrl encode");
  assertEq(relativeUrl("a/b/", "a/b"), "../b", "relUrl target shorter than dir");
  assertEq(relativeUrl("", "index.html"), "index.html", "relUrl empty");
  assertEq(relativeUrl("a/b", "a/b.html"), "b.html", "relUrl sibling");

  // 3. Direct makeHttp covering options that DocumentHost always sets (naming omitted/failing, render omitted, only, files.stats omitted/failing, files.read failing, mayPut omitted, recentExternalSaves, unwait throwing)
  const storage = new MemoryStorage();
  const { socks, sockets } = makeSockets();
  const sent: unknown[] = [];
  const participants = new Participants(sockets, {
    isOpen: () => true,
    reopen: () => Effect.succeed(true),
    activity: () => {},
    viewed: () => Effect.succeed(null),
    greet: () => {},
    avatarOf: () => undefined,
    joined: () => {},
    left: () => {},
    cutVersion: async () => null,
    setTitle: async () => false,
    hello: async () => ({
      type: "hello",
      info: { name: "index.html", path: "index.html", dir: "d", user: "Ada", userId: "ada", writeDelay: 60_000, canEdit: true },
      tree: { entries: [], canEdit: true, moved: [], pages: 1 },
      epoch: 1,
    }),
  });
  const scope = Effect.runSync(Scope.make());
  let clean = false;
  try {
    const fileMap = new Map<string, Uint8Array>([
      [
        "index.html",
        enc('<!doctype html><head><meta name="description" content="desc"></head><h1>T</h1><style>body{background:url("bg.png")}</style>'),
      ],
      ["plain.html", enc('<p>plain</p><a href="https://example.com">e</a><a href="/abs">a</a><a href="#h">h</a><a href="{v}">v</a>')],
      ["pic.png", new Uint8Array([9, 8, 7])],
    ]);
    let failRead = false;
    let failStats = false;
    let omitStats = false;
    let recentSaves: Record<string, number> = { "index.html": 42 };
    let namingMode: "none" | "fail-get" | "fail-set-err" | "fail-set-str" | "ok" = "none";
    let unwaitThrow: "none" | "err" | "str" = "none";

    const roomStore: FileStore["Service"] = {
      list: Effect.sync(() => [...fileMap.keys()]),
      read: (p: string) => (failRead ? Effect.fail(new StoreError({ message: "read failed" })) : Effect.succeed(fileMap.get(p) ?? null)),
      write: (p: string, text: string) =>
        Effect.sync(() => {
          fileMap.set(p, enc(text));
        }),
      remove: (p: string) =>
        Effect.sync(() => {
          fileMap.delete(p);
        }),
      stats: Effect.suspend(() =>
        failStats
          ? Effect.fail(new StoreError({ message: "stats fail" }))
          : Effect.succeed(
              new Map<string, { size?: number; at?: number; hash?: string }>([
                ["index.html", { size: 10, at: 100 }],
                ["pic.png", { size: 3, at: 200, hash: "h1" }],
              ])
            )
      ),
    };
    const room = await Effect.runPromise(
      Room.make({ writeDelay: 60_000, fileDelay: 60_000, log: () => {} }).pipe(
        Effect.provide(Layer.mergeAll(Layer.succeed(FileStore, roomStore), Layer.succeed(StateStore, stateStoreOf(storage)))),
        Scope.provide(scope)
      )
    );
    participants.opened(room, null);
    const pagesLog: number[] = [];
    const buildHttp = (extra: Partial<HostOptions> = {}) =>
      makeHttp({
        room,
        files: omitStats
          ? {
              list: roomStore.list,
              read: roomStore.read,
              write: roomStore.write,
              remove: roomStore.remove,
            }
          : {
              list: roomStore.list,
              read: roomStore.read,
              write: roomStore.write,
              remove: roomStore.remove,
              stats: roomStore.stats,
            },
        doc: { name: "index.html", path: "index.html", dir: "ada" },
        docId: "d-direct",
        participants,
        sandbox: async () => {
          throw new Error("no sandbox");
        },
        personOf: () => ({ id: "ada", name: "Ada" }),
        avatarOf: (p) => `https://example.com/${p.id}.png`,
        maxFileMb: async () => null,
        pagesChanged: (n) => pagesLog.push(n),
        recentExternalSaves: () => recentSaves,
        unwait: async () => {
          if (unwaitThrow === "err") throw new Error("unwait boom");
          if (unwaitThrow === "str") throw "unwait raw";
          return false;
        },
        versions: {
          state: async () => ({
            current: { id: "v1", n: 1, at: "2026-01-01T00:00:00Z", authors: ["ada"], description: "d" },
            versions: [],
            hasMore: false,
            total: 0,
            pending: false,
          }),
          version: async () => null,
          files: async () => {
            throw new Error("versions fail");
          },
          current: async () => new Map(),
        },
        putFile: async () => ({ kind: "text", replaced: false }),
        ...(namingMode === "none"
          ? {}
          : {
              naming: (): Naming => ({
                get: () =>
                  namingMode === "fail-get"
                    ? Effect.fail(new NameError({ message: "get fail" }))
                    : Effect.succeed({
                        id: "d-direct",
                        owner: "ada",
                        title: "T",
                        slug: "s",
                        address: "/ada/s",
                        titleSet: true,
                        slugSet: true,
                      }),
                set: () =>
                  namingMode === "fail-set-err"
                    ? Effect.fail(new NameError({ message: "slug taken" }))
                    : namingMode === "fail-set-str"
                      ? (Effect.fail("raw-fail" as unknown as NameError) as Effect.Effect<never, NameError>)
                      : Effect.succeed({
                          id: "d-direct",
                          owner: "ada",
                          title: "T2",
                          slug: "s",
                          address: "/ada/s",
                          titleSet: true,
                          slugSet: true,
                        }),
              }),
            }),
        ...extra,
      });

    const h1 = buildHttp();
    assertEq(pagesLog, [2], "direct initial pagesChanged");

    // entries: index.html has title, head, relative=true (url("bg.png")); plain.html has no title, no head, relative=false; pic.png has neither
    const t1 = await h1.calls.tree();
    const eIdx = t1.entries.find((e) => e.path === "index.html") as Record<string, unknown>;
    const ePlain = t1.entries.find((e) => e.path === "plain.html") as Record<string, unknown>;
    const ePic = t1.entries.find((e) => e.path === "pic.png") as Record<string, unknown>;
    assertEq(eIdx.title, "T", "index title");
    assertTrue(typeof eIdx.head === "object" && eIdx.head != null, "index head present");
    assertEq(eIdx.relative, true, "index css url relative");
    assertTrue(!("title" in ePlain) && !("head" in ePlain) && ePlain.relative === false, "plain no title/head/rel");
    assertTrue(!("title" in ePic) && !("relative" in ePic), "pic non-page");
    assertEq(t1.single, false, "not single");

    // naming omitted -> calls.rename refuses, GET /api/doc has docName undefined, avatar set, maxFileMb undefined
    assertEq(
      await h1.calls.rename({ id: "ada", name: "Ada" }, { title: "X" }),
      { ok: false, error: "This document can't be renamed." },
      "rename without naming"
    );
    const docRes = await handleFast(h1.handler(new Request("https://example.com/api/doc")));
    const docJson = (await docRes.json()) as Record<string, unknown>;
    assertEq(docJson.avatar, "https://example.com/ada.png", "avatarOf");
    assertTrue(docJson.docName == null && docJson.maxFileMb == null, "docName/maxFileMb absent");

    // GET /api/start: mayPut omitted -> canEdit true, recentExternalSaves present then absent
    const start1 = await handleFast(h1.handler(new Request("https://example.com/api/start")));
    assertEq(start1.headers.get("content-type"), "application/octet-stream", "start content-type");
    const dec1 = decodeStart<Hello>(new Uint8Array(await start1.arrayBuffer()));
    assertEq(dec1.hello.type, "hello", "start hello type");
    assertEq(dec1.hello.tree.canEdit, true, "start canEdit default true");
    assertEq(dec1.hello.recentExternalSaves, { "index.html": 42 }, "start recentExternalSaves present");
    recentSaves = {};
    const start2 = await handleFast(h1.handler(new Request("https://example.com/api/start")));
    const dec2 = decodeStart<Hello>(new Uint8Array(await start2.arrayBuffer()));
    assertTrue(!("recentExternalSaves" in dec2.hello), "start recentExternalSaves omitted when empty");
    // POST /api/start: the rest after the state vector in the body (none here: all of it), with the epoch; else 400.
    const rest = await handleFast(
      h1.handler(new Request("https://example.com/api/start", { method: "POST", body: writeVectors(new Map()) }))
    );
    const decRest = decodeStart<{ epoch?: string }>(new Uint8Array(await rest.arrayBuffer()));
    const fromRest = new DocSet();
    applyStart(fromRest, decRest.parts);
    const fromStart = new DocSet();
    applyStart(fromStart, dec2.parts);
    assertTrue(decRest.hello.epoch === dec2.hello.epoch && decRest.next === null, "start's rest: the epoch, nothing after it");
    assertTrue(Y.equalSnapshots(Y.snapshot(fromRest.tree), Y.snapshot(fromStart.tree)), "start's rest: the whole state");
    const notVector = await handleFast(
      h1.handler(new Request("https://example.com/api/start", { method: "POST", body: new Uint8Array([200]) }))
    );
    assertEq(notVector.status, 400, "start's rest refuses a body that is no state vector");
    const tooLarge = await handleFast(
      h1.handler(new Request("https://example.com/api/start", { method: "POST", body: new Uint8Array((1 << 20) + 1) }))
    );
    assertEq(tooLarge.status, 413, "start's rest refuses a body over 1 MB");

    // open_page without naming -> fallback "/<owner>/<slug>/plain"
    const openFallback = await handleFast(
      h1.handler(
        new Request("https://example.com/api/operations/open_page", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "plain" }),
        })
      )
    );
    assertTrue((await openFallback.text()).includes("/<owner>/<slug>/plain"), "openFor fallback address");

    // render omitted -> "no browser"
    const noBrowser = await handleFast(
      h1.handler(
        new Request("https://example.com/api/operations/eval_in_page", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "index.html", expression: "1" }),
        })
      )
    );
    assertTrue((await noBrowser.text()).includes("no browser"), "render omitted message");

    // files.stats failing -> graceful fallback; omitStats -> graceful fallback; UTF-8 multi-byte size
    await Effect.runPromise(
      room.push("index.html", "<h1>héllo</h1>", "storage", null, participants.of({ id: "ada", name: "Ada" }, null, true))
    );
    await Effect.runPromise(room.flush);
    const fOk = await h1.calls.files();
    const fIdx = fOk.files.find((f) => f.path === "index.html")!;
    const fPic = fOk.files.find((f) => f.path === "pic.png")!;
    assertEq(fIdx.kind, "text", "fileStats text kind");
    assertEq(fPic.kind, "file", "fileStats binary kind");
    assertEq(fIdx.size, enc("<h1>héllo</h1>").length, "fileStats utf8 byte len");
    assertEq(fIdx.type, "text/html", "fileStats strip charset");
    assertEq(fPic.size, 3, "fileStats blob size");
    assertEq(fPic.at, 200, "fileStats blob at");

    failStats = true;
    const fFallback = await h1.calls.files();
    assertEq(fFallback.files.find((f) => f.path === "pic.png")?.size, null, "fileStats error fallback null size");
    assertEq(fFallback.files.find((f) => f.path === "pic.png")?.at, null, "fileStats error fallback null at");
    failStats = false;

    // files.read failing -> GET /api/stored/* hits Effect.catch -> failed() -> 500
    failRead = true;
    const stored500 = await handleFast(h1.handler(new Request("https://example.com/api/stored/index.html")));
    assertEq(stored500.status, 500, "stored read failure 500");
    assertTrue((await stored500.text()).includes("read failed"), "stored read failure text");
    failRead = false;

    // GET /api/stored/missing -> 404 "Not found"; PUT /api/stored without mayPut & without If-Match -> 200; GET /api/stored/index.html -> exact bytes + headers
    const stored404 = await handleFast(h1.handler(new Request("https://example.com/api/stored/missing.txt")));
    assertEq(stored404.status, 404, "stored missing 404");
    assertEq(await stored404.text(), "Not found", "stored missing body");
    const directPutNoMatch = await handleFast(
      h1.handler(new Request("https://example.com/api/stored/index.html", { method: "PUT", body: "<h1>héllo2</h1>" }))
    );
    assertEq(directPutNoMatch.status, 200, "direct PUT /api/stored without mayPut/If-Match 200");
    await Effect.runPromise(room.flush);
    const storedOk = await handleFast(h1.handler(new Request("https://example.com/api/stored/index.html")));
    const storedBytes = new Uint8Array(await storedOk.arrayBuffer());
    assertEq(storedOk.status, 200, "stored ok 200");
    assertEq(storedOk.headers.get("content-type"), "application/octet-stream", "stored ct");
    assertEq(storedOk.headers.get("cache-control"), "no-store", "stored cc");
    assertEq(storedOk.headers.get("etag"), `"${digest(storedBytes)}"`, "stored etag");

    // unwait throwing Error vs string -> treeOp status 500 (on non-existent waiting path)
    unwaitThrow = "err";
    const errDel = await h1.calls.treeOp({ op: "delete", path: "waiting-only.bin" }, { login: "ada" });
    assertEq(errDel, { ok: false, status: 500, error: "unwait boom" }, "treeOp non-TreeError Error");
    unwaitThrow = "str";
    const strDel = await h1.calls.treeOp({ op: "delete", path: "waiting-only.bin" }, { login: "ada" });
    assertEq(strDel, { ok: false, status: 500, error: "unwait raw" }, "treeOp non-TreeError string");
    unwaitThrow = "none";

    // treeOp non-move/non-delete (newPage + newFolder) + moves ring buffer (> 50 shifts oldest, == 50 does NOT shift)
    const ws: TabSocket = { send: (m) => sent.push(m), close: () => {} };
    socks.set(ws, { id: "t1", readOnly: false, epoch: room.epoch, person: { id: "ada", name: "Ada" }, events: true });
    participants.join(ws);
    sent.length = 0;
    const mkFolder = await h1.calls.treeOp({ op: "new_folder", path: "sub" }, { login: "ada" });
    assertEq(mkFolder.ok, true, "new_folder ok");
    const folderMsgs = parseJsonMsgs(sent);
    assertTrue(!folderMsgs.some((m) => "moved" in m || "deleted" in m), "new_folder emits no moved/deleted");
    assertTrue((await h1.calls.files()).folders.includes("sub"), "files lists folder");

    const mkPage = await h1.calls.treeOp({ op: "new_page", path: "m0.html" }, { login: "ada" });
    assertEq(mkPage.ok, true, "new_page ok");
    for (let i = 0; i < 50; i++) {
      const mv = await h1.calls.treeOp({ op: "move", from: `m${i}.html`, to: `m${i + 1}.html` }, { login: "ada" });
      assertEq(mv.ok, true, `move ${i}`);
    }
    const at50 = await h1.calls.tree();
    assertEq(at50.moved.length, 50, "50 moves exact length");
    assertEq(at50.moved[0], { from: "m0.html", to: "m1.html" }, "50 moves first kept");
    at50.moved.push({ from: "fake", to: "fake" });
    assertEq((await h1.calls.tree()).moved.length, 50, "tree().moved is defensive copy");
    await h1.calls.treeOp({ op: "move", from: "m50.html", to: "m51.html" }, { login: "ada" });
    const at51 = await h1.calls.tree();
    assertEq(at51.moved.length, 50, "51st move shifts to 50");
    assertEq(at51.moved[0], { from: "m1.html", to: "m2.html" }, "51st move dropped oldest");
    assertEq(at51.moved[49], { from: "m50.html", to: "m51.html" }, "51st move kept newest");

    await h1.dispose();

    // Direct makeHttp with only: "index.html", omitStats: true, and naming failure modes
    omitStats = true;
    namingMode = "fail-get";
    const hOnly = buildHttp({ only: "index.html" });
    assertEq((await hOnly.calls.tree()).single, true, "only tree single");
    assertEq((await hOnly.calls.files()).single, true, "only files single");
    const onlyHello = await hOnly.hello({ id: "ada", name: "Ada" }, true);
    assertEq(onlyHello.tree.canEdit, false, "only hello canEdit false");
    const onlyPut = await handleFast(hOnly.handler(new Request("https://example.com/api/stored/plain.html", { method: "PUT", body: "x" })));
    assertEq(onlyPut.status, 403, "only PUT non-index 403");
    assertTrue((await onlyPut.text()).includes("single file index.html"), "only PUT message");
    const docFailGet = await handleFast(hOnly.handler(new Request("https://example.com/api/doc")));
    assertTrue(((await docFailGet.json()) as Record<string, unknown>).docName == null, "naming.get fail -> absent");
    await hOnly.dispose();

    namingMode = "fail-set-err";
    const hFailErr = buildHttp();
    assertEq(
      await hFailErr.calls.rename({ id: "ada", name: "Ada" }, { slug: "taken" }),
      { ok: false, error: "slug taken" },
      "rename fail Error"
    );
    await hFailErr.dispose();

    namingMode = "fail-set-str";
    const hFailStr = buildHttp();
    assertEq(
      await hFailStr.calls.rename({ id: "ada", name: "Ada" }, { slug: "taken" }),
      { ok: false, error: "raw-fail" },
      "rename fail string"
    );
    await hFailStr.dispose();

    // origin guard: http://doc and *.invalid do not set origin -> render fails "doesn't know its own address yet"
    const renderCalls: { path: string; html: string; origin: string; by: string }[] = [];
    const hOrigin = buildHttp({
      render: async (job) => {
        renderCalls.push({ path: job.path, html: job.html, origin: job.origin, by: job.by });
        return { errors: [], value: `rendered:${job.path}` };
      },
    });
    const rDocOrigin = await handleFast(
      hOrigin.handler(
        new Request("http://doc/api/operations/eval_in_page", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "index.html", expression: "1" }),
        })
      )
    );
    assertTrue((await rDocOrigin.text()).includes("doesn't know its own address yet"), "http://doc does not set origin");
    const rInvOrigin = await handleFast(
      hOrigin.handler(
        new Request("https://x.invalid/api/operations/eval_in_page", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "index.html", expression: "1" }),
        })
      )
    );
    assertTrue((await rInvOrigin.text()).includes("doesn't know its own address yet"), ".invalid does not set origin");
    // Now real origin sets origin; test non-preview render with clean address, default path, non-page path, missing path
    const rReal = await handleFast(
      hOrigin.handler(
        new Request("https://app.example.com/api/operations/eval_in_page", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: " ./plain ", expression: "1" }),
        })
      )
    );
    assertEq(rReal.status, 200, "render clean address 200");
    assertEq(renderCalls[0]?.path, "plain.html", "render resolved clean path");
    assertEq(renderCalls[0]?.origin, "https://app.example.com", "render captured origin");
    const rDefault = await handleFast(
      hOrigin.handler(
        new Request("https://app.example.com/api/operations/eval_in_page", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expression: "1" }),
        })
      )
    );
    assertEq(rDefault.status, 200, "render default path 200");
    assertEq(renderCalls[1]?.path, "index.html", "render defaulted to doc.path");
    const rNonPage = await handleFast(
      hOrigin.handler(
        new Request("https://app.example.com/api/operations/eval_in_page", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "pic.png", expression: "1" }),
        })
      )
    );
    assertEq(rNonPage.status, 400, "render non-page 400");
    assertTrue((await rNonPage.text()).includes("no page pic.png"), "render non-page error");
    const rMissPage = await handleFast(
      hOrigin.handler(
        new Request("https://app.example.com/api/operations/eval_in_page", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "missing.html", expression: "1" }),
        })
      )
    );
    assertEq(rMissPage.status, 400, "render missing page 400");

    // turn-diff catches versions.files error -> { diff: "" }
    const tdErr = await handleFast(hOrigin.handler(new Request("https://app.example.com/api/turn-diff")));
    assertEq(await tdErr.json(), { diff: "" }, "turn-diff error fallback");

    await hOrigin.dispose();
    clean = true;
  } finally {
    if (clean) await Effect.runPromise(Scope.close(scope, Exit.void));
  }
  void storage;
}

function HttpServerResponseToWeb(r: ReturnType<typeof failed>): Response {
  const status = r.status;
  const body = (r.body as { body?: Uint8Array }).body;
  return new Response(body ? new Uint8Array(body) : null, { status });
}

/** Deep checks through DocumentHost for HTTP routes, live ranking/timeouts, work API, /api/stored problems, /doc/ warm redirects & ranges. */
export async function checkHttpRoutesDeep(): Promise<void> {
  await checkDirectHttpHelpers();

  const storage = new MemoryStorage();
  const blobs = new MemoryBlobs();
  const pagesHistory: number[] = [];
  const bgPromises: Promise<unknown>[] = [];
  const { socks, sockets } = makeSockets();
  const sent1: unknown[] = [];
  const sent2: unknown[] = [];
  const host = new DocumentHost(
    makeRichDeps(storage, blobs, {
      perms: [
        { login: "ada", role: "owner" },
        { login: "bo", role: "viewer" },
      ],
      render: async (job) => ({ errors: [], value: job.html }),
      pagesHistory,
      bgPromises,
    }),
    sockets
  );
  await Effect.runPromise(
    host.create(
      "ada",
      "doc1",
      {
        "index.html": '<h1>Home</h1><img src="pic.png"><p>body</p>',
        "other.html": '<h1>Other</h1><a href="https://example.com">x</a>',
        "sub/index.html": "<h1>Sub</h1>",
        "sub/page.html": "<h1>SubPage</h1>",
        "pic.png": new Uint8Array([1, 2, 3, 4, 5, 6]),
      },
      "index.html",
      { expires: null }
    )
  );
  // Seed a non-blob stored asset to cover warm /doc/* stored bytes + Range + 304
  await storage.put(KEYS.file + "raw.bin", new Uint8Array([10, 20, 30, 40, 50]));

  const opened = (await Effect.runPromise(
    host.admit(
      new Request("https://example.com/api/doc", {
        headers: { [DOC_HEADERS.person]: JSON.stringify({ id: "ada", name: "Ada" }), [DOC_HEADERS.access]: "edit" },
      })
    )
  ))!;
  const ws1: TabSocket = { send: (m) => sent1.push(m), close: () => {} };
  const ws2: TabSocket = { send: (m) => sent2.push(m), close: () => {} };
  socks.set(ws1, { id: "t1", readOnly: false, epoch: opened.room.epoch, person: { id: "ada", name: "Ada" }, events: true });
  host.participants.join(ws1);

  // 1. open_page: 1 tab (singular), index.html (no trailing slash), ?edit/#edit stripping; then 2 tabs (plural)
  sent1.length = 0;
  const open1Idx = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/open_page", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ path: "index.html" }),
      })
    )
  );
  const open1IdxTxt = await open1Idx.text();
  assertTrue(open1IdxTxt.includes("(/ada/doc)") && !open1IdxTxt.includes("in all"), "openFor 1 tab index no trailing slash");
  assertTrue(
    parseJsonMsgs(sent1).some((m) => m.type === "open" && m.path === "index.html"),
    "openFor sent open msg"
  );

  sent1.length = 0;
  const open1Other = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/open_page", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ path: " ./other?edit " }),
      })
    )
  );
  assertTrue((await open1Other.text()).includes("Opened other.html (/ada/doc/other) in Ada's editor."), "openFor ?edit stripped");

  // Join 2nd tab -> plural message + both tabs get open msg
  socks.set(ws2, { id: "t2", readOnly: false, epoch: opened.room.epoch, person: { id: "ada", name: "Ada" }, events: true });
  host.participants.join(ws2);
  sent1.length = 0;
  sent2.length = 0;
  const open2 = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/open_page", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ path: "other#edit" }),
      })
    )
  );
  assertTrue((await open2.text()).includes("in all 2 of their tabs"), "openFor 2 tabs plural");
  assertTrue(
    parseJsonMsgs(sent1).some((m) => m.type === "open" && m.path === "other.html"),
    "openFor tab1"
  );
  assertTrue(
    parseJsonMsgs(sent2).some((m) => m.type === "open" && m.path === "other.html"),
    "openFor tab2"
  );
  const openMissMsg = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/open_page", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ path: "no-such-page" }),
      })
    )
  );
  assertEq(openMissMsg.status, 400, "openFor missing status");
  assertTrue(((await openMissMsg.json()) as { error: string }).error.includes('no page "no-such-page"'), "openFor missing message");
  const openNonPage = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/open_page", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ path: "pic.png" }),
      })
    )
  );
  assertEq(openNonPage.status, 400, "openFor non-page refused");

  // 2. live() ranking & early focus & timeout cases
  const runLive = async (answers: { value?: string; declined?: boolean; rank?: number }[], triggerTimeout = false) => {
    sent1.length = 0;
    const go = async (fireTimeout?: () => void) => {
      const p = handleFast(
        host.handle(
          new Request("https://example.com/api/operations/eval_in_page", {
            method: "POST",
            headers: { ...adaHdrs, "content-type": "application/json" },
            body: JSON.stringify({ expression: "1+1", live: true }),
          })
        )
      );
      let msg: { id?: string } | undefined;
      for (let i = 0; i < 40 && !msg; i++) {
        await new Promise((r) => setTimeout(r, 0));
        msg = parseJsonMsgs(sent1).find((m) => m.type === "live") as { id?: string } | undefined;
      }
      assertTrue(typeof msg?.id === "string", "live msg has id");
      for (const a of answers) {
        const ack = await handleFast(
          host.handle(
            new Request("https://example.com/api/live", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ id: msg!.id, ...a }),
            })
          )
        );
        assertEq(await ack.json(), { ok: true }, "POST /api/live returns { ok: true }");
      }
      if (fireTimeout) {
        await new Promise((r) => setTimeout(r, 0));
        fireTimeout();
      }
      return { res: await p, id: msg!.id! };
    };
    return triggerTimeout ? await withManualLongTimeouts(go) : await go();
  };

  // A: declined rank 2 does NOT win early; rank 1 beats declined rank 2
  const liveA = await runLive([
    { value: JSON.stringify({ inspect: { value: "dec" }, tab: { page: "index.html" } }), declined: true, rank: 2 },
    { value: JSON.stringify({ inspect: { value: "vis-beat-dec" }, tab: { page: "index.html" } }), rank: 1 },
  ]);
  assertTrue((await liveA.res.text()).includes("vis-beat-dec"), "live rank 1 beats declined rank 2");

  // B: non-declined rank 2 wins IMMEDIATELY with only 1 answer of 2 tabs!
  const liveB = await runLive([
    { value: JSON.stringify({ inspect: { value: "early-focus" }, tab: { page: "index.html", focused: true } }), rank: 2 },
  ]);
  assertTrue((await liveB.res.text()).includes("early-focus"), "live rank 2 wins early");

  // C: rank 0 vs rank 1 (both orders) + undefined rank vs rank 1
  const liveC1 = await runLive([
    { value: JSON.stringify({ inspect: { value: "bg0" }, tab: { page: "index.html" } }), rank: 0 },
    { value: JSON.stringify({ inspect: { value: "vis1" }, tab: { page: "index.html" } }), rank: 1 },
  ]);
  assertTrue((await liveC1.res.text()).includes("vis1"), "live rank 1 beats rank 0 (0 first)");
  const liveC2 = await runLive([
    { value: JSON.stringify({ inspect: { value: "vis1-first" }, tab: { page: "index.html" } }), rank: 1 },
    { value: JSON.stringify({ inspect: { value: "bg0-second" }, tab: { page: "index.html" } }), rank: 0 },
  ]);
  assertTrue((await liveC2.res.text()).includes("vis1-first"), "live rank 1 beats rank 0 (1 first)");
  const liveC3 = await runLive([
    { value: JSON.stringify({ inspect: { value: "undef-rank" }, tab: { page: "index.html" } }) },
    { value: JSON.stringify({ inspect: { value: "rank1-win" }, tab: { page: "index.html" } }), rank: 1 },
  ]);
  assertTrue((await liveC3.res.text()).includes("rank1-win"), "live rank 1 beats undefined rank");
  const liveC4 = await runLive([
    { value: JSON.stringify({ inspect: { value: "neg-rank" }, tab: { page: "index.html" } }), rank: -1 },
    { value: JSON.stringify({ inspect: { value: "undef-beats-neg" }, tab: { page: "index.html" } }) },
  ]);
  assertTrue((await liveC4.res.text()).includes("undef-beats-neg"), "live undefined rank (0) beats -1");

  // D: timeout with 0 answers -> late error; timeout with 1 non-focused answer -> returns that answer; late POST to deleted id returns { ok: true }
  const liveLate = await runLive([], true);
  assertTrue((await liveLate.res.text()).includes("didn't send an answer back in time"), "live 0-answer timeout");
  const lateAck = await handleFast(
    host.handle(
      new Request("https://example.com/api/live", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ id: liveLate.id, value: "{}" }),
      })
    )
  );
  assertEq(await lateAck.json(), { ok: true }, "stale live id ack ok");

  const livePartial = await runLive(
    [{ value: JSON.stringify({ inspect: { value: "partial-only" }, tab: { page: "index.html" } }), rank: 1 }],
    true
  );
  assertTrue((await livePartial.res.text()).includes("partial-only"), "live timeout picks partial best");

  // E: explainBadRequests -> POST /api/live with invalid payload -> 400 { ok: false, error }
  const badLive = await handleFast(
    host.handle(
      new Request("https://example.com/api/live", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ rank: "not-a-number" }),
      })
    )
  );
  const badLiveJson = (await badLive.json()) as { ok: boolean; error: string };
  assertEq(badLive.status, 400, "explainBadRequests status 400");
  assertEq(badLiveJson.ok, false, "explainBadRequests ok false");
  assertTrue(badLiveJson.error.length > 0, "explainBadRequests error non-empty");

  // 3. operationsApi: 404 unknown op, 400 op failed, agent edit (via + turn + grant), POST /api/operations/done, workApi undo/redo/undoTurn/turnDiff
  const unknownOp = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/no_such_op", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({}),
      })
    )
  );
  assertEq(unknownOp.status, 404, "unknown op 404");

  const badOp = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/read", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ path: "does-not-exist.html" }),
      })
    )
  );
  assertEq(badOp.status, 400, "failed op 400");

  // GET /api/turn-diff before any turn -> empty ""
  const tdBefore = (await (
    await handleFast(host.handle(new Request("https://example.com/api/turn-diff", { headers: adaHdrs })))
  ).json()) as {
    diff: string;
  };
  assertEq(tdBefore.diff, "", "turn-diff empty before any turn");

  // Real agent edit via write with via + turn + grant
  const editRes = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/write", {
        method: "POST",
        headers: { ...agentHdrs("turn-1", "grant-1"), "content-type": "application/json" },
        body: JSON.stringify({ path: "index.html", content: '<h1>AgentEdit</h1><img src="pic.png"><p>body</p>' }),
      })
    )
  );
  assertEq(editRes.status, 200, "agent write 200");
  // Also write with content_base64 (exercises filesAccess.writeBytes -> Uploads.putFile)
  const b64Res = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/write", {
        method: "POST",
        headers: { ...agentHdrs("turn-1", "grant-1"), "content-type": "application/json" },
        body: JSON.stringify({ path: "from-b64.txt", content_base64: Buffer.from("hello-b64").toString("base64") }),
      })
    )
  );
  assertEq(b64Res.status, 200, "write_file content_base64 200");
  assertEq((await host.roomText("from-b64.txt"))?.toString(), "hello-b64", "write_file content_base64 stored");

  // POST /api/turn-done
  const doneRes = await handleFast(
    host.handle(new Request("https://example.com/api/turn-done", { method: "POST", headers: agentHdrs("turn-1", "grant-1") }))
  );
  assertEq(doneRes.status, 200, "turn-done 200");
  assertEq(await doneRes.json(), { ok: true }, "turn-done body");

  // GET /api/undo, GET /api/turn-diff, POST /api/undo, POST /api/redo, POST /api/undo-turn (>0 then 0)
  const undoable = (await (await handleFast(host.handle(new Request("https://example.com/api/undo", { headers: adaHdrs })))).json()) as {
    count: number;
    redo: number;
    turn: { changes: number; files: string[]; version: string | null } | null;
  };
  assertTrue(undoable.count >= 1, "undoable count >= 1");
  assertTrue(undoable.turn != null && undoable.turn.version != null, "undoable has turn with version");
  const tdRes = await handleFast(host.handle(new Request("https://example.com/api/turn-diff", { headers: adaHdrs })));
  const tdJson = (await tdRes.json()) as { diff: string };
  assertTrue(tdJson.diff.includes("AgentEdit"), "turn-diff contains edit");

  const uRes = await handleFast(host.handle(new Request("https://example.com/api/undo", { method: "POST", headers: adaHdrs })));
  assertEq(uRes.status, 200, "POST /api/undo 200");
  assertTrue(((await host.roomText("index.html"))?.toString() ?? "").includes("Home"), "POST /api/undo reverted AgentEdit");
  const rRes = await handleFast(host.handle(new Request("https://example.com/api/redo", { method: "POST", headers: adaHdrs })));
  assertEq(rRes.status, 200, "POST /api/redo 200");
  assertTrue(((await host.roomText("index.html"))?.toString() ?? "").includes("AgentEdit"), "POST /api/redo restored AgentEdit");
  const ut1 = (await (
    await handleFast(host.handle(new Request("https://example.com/api/undo-turn", { method: "POST", headers: adaHdrs })))
  ).json()) as { undone: number };
  assertTrue(ut1.undone >= 1, "first undo-turn >= 1");
  const ut2 = (await (
    await handleFast(host.handle(new Request("https://example.com/api/undo-turn", { method: "POST", headers: adaHdrs })))
  ).json()) as { undone: number };
  assertEq(ut2.undone, 0, "second undo-turn 0");
  const tdAfterUndo = (await (
    await handleFast(host.handle(new Request("https://example.com/api/turn-diff", { headers: adaHdrs })))
  ).json()) as {
    diff: string;
  };
  assertTrue(!tdAfterUndo.diff.includes("AgentEdit"), "turn-diff no longer contains undone edit");

  // 4. GET /api/start for viewer -> canEdit: false; GET /api/doc for viewer -> canEdit: false
  const startBo = await handleFast(host.handle(new Request("https://example.com/api/start", { headers: boHdrs })));
  const decBo = decodeStart<Hello>(new Uint8Array(await startBo.arrayBuffer()));
  assertEq(decBo.hello.tree.canEdit, false, "start viewer tree.canEdit false");
  assertEq(decBo.hello.info.canEdit, false, "start viewer info.canEdit false");
  const yCheck = new DocSet();
  applyStart(yCheck, decBo.parts);
  assertTrue(hasFile(yCheck, "index.html"), "start state contains room doc");

  // 5. PUT /api/stored/*: weak ETag W/"...", bad.js syntax problems (<= 5), clean HTML no problems, .txt no problems, 412 with ETag, 415 without ETag, 400 Bad path, 403 viewer text
  const badStored = await handleFast(host.handle(new Request("https://example.com/api/stored/..%2Fx", { headers: adaHdrs })));
  assertEq(await badStored.text(), "Bad path", "stored bad path body");
  const boPut = await handleFast(
    host.handle(new Request("https://example.com/api/stored/index.html", { method: "PUT", headers: boHdrs, body: "x" }))
  );
  assertEq(boPut.status, 403, "stored viewer 403");
  assertTrue((await boPut.text()).includes("only view"), "stored viewer message");

  const curIdx = await handleFast(host.handle(new Request("https://example.com/api/stored/index.html", { headers: adaHdrs })));
  const etag = curIdx.headers.get("etag") ?? "";
  const weakPut = await handleFast(
    host.handle(
      new Request("https://example.com/api/stored/index.html", {
        method: "PUT",
        headers: { ...adaHdrs, "if-match": `W/${etag}` },
        body: '<h1>WeakOK</h1><img src="pic.png"><p>body</p>',
      })
    )
  );
  const weakJson = (await weakPut.json()) as Record<string, unknown>;
  assertEq(weakPut.status, 200, "stored weak If-Match 200");
  assertTrue(!("problems" in weakJson), "clean html has no problems key");
  assertTrue(weakPut.headers.get("etag") != null, "stored ok has etag");

  const jsBadPut = await handleFast(
    host.handle(
      new Request("https://example.com/api/stored/bad.js", {
        method: "PUT",
        headers: adaHdrs,
        body: "function (\nfunction (\nfunction (\nfunction (\nfunction (\nfunction (\n",
      })
    )
  );
  const jsBadJson = (await jsBadPut.json()) as { ok: boolean; problems?: { path: string }[] };
  assertEq(jsBadPut.status, 200, "stored bad.js 200");
  assertTrue(
    Array.isArray(jsBadJson.problems) && jsBadJson.problems.length >= 1 && jsBadJson.problems.length <= 5,
    "stored bad.js problems"
  );
  assertEq(jsBadJson.problems?.[0]?.path, "bad.js", "stored problem path");
  const jsStalePut = await handleFast(
    host.handle(
      new Request("https://example.com/api/stored/bad.js", {
        method: "PUT",
        headers: { ...adaHdrs, "if-match": '"stale-etag"' },
        body: "function (",
      })
    )
  );
  assertEq(jsStalePut.status, 412, "stored stale bad.js 412");
  assertTrue(!("problems" in ((await jsStalePut.json()) as Record<string, unknown>)), "stale 412 omits problems");

  const txtBadPut = await handleFast(
    host.handle(new Request("https://example.com/api/stored/note.txt", { method: "PUT", headers: adaHdrs, body: "function (" }))
  );
  assertTrue(!("problems" in ((await txtBadPut.json()) as Record<string, unknown>)), "non-checkable txt has no problems");

  const binPut = await handleFast(
    host.handle(new Request("https://example.com/api/stored/pic.png", { method: "PUT", headers: adaHdrs, body: "x" }))
  );
  assertEq(binPut.status, 415, "stored binary 415");
  assertEq(binPut.headers.get("etag"), null, "stored 415 has no etag");

  // 6. Warm /doc/*: clean redirect with query, trailing slash redirect, blobPointer, stored Range 206 & 304, 404 missing/bad
  const passHdr = { [DOC_HEADERS.checked]: "files" };
  const redirOther = await handleFast(host.handle(new Request("https://example.com/doc/other?q=1", { headers: passHdr })));
  assertEq(redirOther.status, 302, "warm /doc/other 302");
  assertEq(redirOther.headers.get("location"), "other.html?q=1", "warm /doc/other location+query");
  assertEq(redirOther.headers.get("cache-control"), "no-store", "warm 302 cache-control");

  const redirSub = await handleFast(host.handle(new Request("https://example.com/doc/sub/", { headers: passHdr })));
  assertEq(redirSub.status, 302, "warm /doc/sub/ 302");
  assertEq(redirSub.headers.get("location"), "index.html", "warm /doc/sub/ location");
  const redirSubFolder = await handleFast(host.handle(new Request("https://example.com/doc/sub", { headers: passHdr })));
  assertEq(redirSubFolder.status, 302, "warm /doc/sub folder 302");
  assertEq(redirSubFolder.headers.get("location"), "sub/index.html", "warm /doc/sub folder location");

  const warmRoomDoc = await handleFast(host.handle(new Request("https://example.com/doc/", { headers: passHdr })));
  assertTrue((warmRoomDoc.headers.get("server-timing") ?? "").includes("room"), "warm room doc server-timing=room");
  const warmBadDoc = await handleFast(host.handle(new Request("https://example.com/doc/..%2Fx", { headers: passHdr })));
  assertEq(warmBadDoc.status, 404, "warm bad doc 404");
  assertEq(await warmBadDoc.text(), "Not found", "warm bad doc text");
  const warmMissDoc = await handleFast(host.handle(new Request("https://example.com/doc/nope.html", { headers: passHdr })));
  assertEq(warmMissDoc.status, 404, "warm miss doc 404");
  assertEq(await warmMissDoc.text(), "Not found", "warm miss doc text");

  const redirSubPage = await handleFast(host.handle(new Request("https://example.com/doc/sub/page?k=2", { headers: passHdr })));
  assertEq(redirSubPage.status, 302, "warm /doc/sub/page 302");
  assertEq(redirSubPage.headers.get("location"), "page.html?k=2", "warm /doc/sub/page location");

  const blobRes = await handleFast(host.handle(new Request("https://example.com/doc/pic.png", { headers: passHdr })));
  assertEq(blobRes.status, 200, "warm blobPointer 200");
  assertEq(blobRes.headers.get("cache-control"), "no-cache", "warm blobPointer cache-control");
  assertTrue(blobRes.headers.get("x-erga-blob") != null, "warm blobPointer header");

  const rawFull = await handleFast(host.handle(new Request("https://example.com/doc/raw.bin", { headers: passHdr })));
  assertEq(rawFull.status, 200, "warm stored asset 200");
  assertTrue((rawFull.headers.get("server-timing") ?? "").includes("stored"), "warm stored asset server-timing=stored");
  assertEq([...new Uint8Array(await rawFull.arrayBuffer())], [10, 20, 30, 40, 50], "warm stored asset bytes");
  const rawRange = await handleFast(
    host.handle(new Request("https://example.com/doc/raw.bin", { headers: { ...passHdr, range: "bytes=1-2" } }))
  );
  assertEq(rawRange.status, 206, "warm stored asset Range 206");
  assertEq([...new Uint8Array(await rawRange.arrayBuffer())], [20, 30], "warm stored asset Range bytes");
  const raw304 = await handleFast(
    host.handle(
      new Request("https://example.com/doc/raw.bin", { headers: { ...passHdr, "if-none-match": rawFull.headers.get("etag") ?? "" } })
    )
  );
  assertEq(raw304.status, 304, "warm stored asset 304");

  // 7. room.onTree pagesChanged + rename broadcast
  sent1.length = 0;
  const pagesBeforeMove = pagesHistory.length;
  await Effect.runPromise(host.call((c) => c.treeOp({ op: "move", from: "other.html", to: "moved.html" }, { login: "ada" })));
  assertEq(pagesHistory.length, pagesBeforeMove, "move does not change page count");
  const treeMsgsMove = parseJsonMsgs(sent1);
  assertTrue(
    treeMsgsMove.some((m) => m.type === "tree" && "entries" in m),
    "onTree broadcast entries"
  );
  assertTrue(
    treeMsgsMove.some((m) => m.type === "tree" && "moved" in m),
    "treeOp broadcast moved"
  );

  sent1.length = 0;
  await Effect.runPromise(host.call((c) => c.treeOp({ op: "delete", path: "moved.html" }, { login: "ada" })));
  assertTrue(pagesHistory.length > pagesBeforeMove && pagesHistory.at(-1) === 3, "delete updates page count");
  assertTrue(
    parseJsonMsgs(sent1).some((m) => m.type === "tree" && m.deleted === "moved.html"),
    "treeOp broadcast deleted"
  );

  sent1.length = 0;
  await Effect.runPromise(host.call((c) => c.rename({ id: "ada", name: "Ada" }, { title: "Renamed" })));
  assertTrue(
    parseJsonMsgs(sent1).some((m) => m.type === "name"),
    "rename broadcast name"
  );

  // Wait for any background promises (setPages)
  await Promise.allSettled(bgPromises);
}
