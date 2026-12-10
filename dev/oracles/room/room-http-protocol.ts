// Protocol oracle for document/api/http.ts:
//   - GET /api/doc, GET /api/start (permissions, content-type, recentExternalSaves), GET /api/files (kind, size, at, hash, type),
//     GET/PUT /api/stored/* (If-Match, single-file only, viewer 403, clean vs syntax problems, 412 no-etag, 415, 404).
//   - Open-room GET /doc/* (nested relativeUrl redirects, trailing slash, percent-encoded, 304, 206, X-Erga-Blob, X-Erga-Source room|stored, 404).
//   - Live page ranking & POST /api/live (0 tabs, focused rank=2 early win, declined rank=2 does not win early & loses to rank=0, invalid JSON 400),
//     render (default path, clean path, non-page file rejected, preview edits, origin preserved across http://doc & .invalid),
//     open_page (0/1/2 tabs, exact/clean/empty/non-page, URL formatting), undo/redo/undo-turn/turn-diff,
//     pagesChanged dedup, treeOp delete unwait + non-delete no-deleted broadcast, moves 50-cap, entries() title/head/relative.
// Imported by dev/oracles/room/room-host-uploads.oracle.test.ts.

import * as Effect from "effect/Effect";
import * as Y from "yjs";
import { DOC_HEADERS, type Hello } from "../../../contracts/http/document.ts";
import { decodeStart } from "../../../contracts/room/socket.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import type { DocumentDeps, DocumentDirectory } from "../../../document/life/document.ts";
import { files as yFiles } from "../../../document/model/content.ts";
import type { Sockets, Tab, TabSocket } from "../../../document/room/participants.ts";
import { KEYS } from "../../../document/store/storage.ts";
import type { DeliveredProblem } from "../../../shared/problem-hold.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, pass, violation } from "../index.ts";

const enc = (s: string) => new TextEncoder().encode(s);

async function awaitTimeout<T>(p: Promise<T>, ms = 500): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p.then((value) => ({ done: true as const, value })),
      new Promise<{ done: false }>((r) => {
        timer = setTimeout(() => r({ done: false }), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Runs host.handle() with a short timeout so mutated routes returning undefined fail fast instead of hanging 15s. */
async function handleFast(host: DocumentHost, req: Request, ms = 500): Promise<Response> {
  const got = await awaitTimeout(Effect.runPromise(host.handle(req)), ms);
  if (!got.done) throw new Error(`handleFast timed out on ${req.method} ${req.url}`);
  return got.value;
}

function makeDeps(
  storage: MemoryStorage,
  blobs: MemoryBlobs | undefined,
  opts: {
    perms?: { login: string; role: "owner" | "editor" | "viewer" }[];
    render?: DocumentDeps["render"];
    diskStorage?: MemoryStorage;
    onProblem?: (p: DeliveredProblem) => void;
    avatarOf?: DocumentDeps["avatarOf"];
    pagesLog?: number[];
    bg?: Promise<unknown>[];
    holdMs?: number;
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
  const perms = opts.perms ?? [
    { login: "ada", role: "owner" },
    { login: "bo", role: "viewer" },
  ];
  const directory: DocumentDirectory = {
    get: async () => row,
    rename: async (_id, patch) => {
      row = {
        ...row,
        ...(patch.title !== undefined ? { title: patch.title || "Untitled", titleSet: Boolean(patch.title) } : {}),
        ...(patch.slug !== undefined && patch.slug ? { slug: patch.slug, slugSet: true } : {}),
      };
      return { doc: row };
    },
    add: async () => ({ doc: row }),
    edited: async () => ({ doc: row, renamed: false }),
    setPages: async (_id, n) => {
      opts.pagesLog?.push(n);
    },
    setExpires: async () => {},
    keep: async () => {},
    remove: async () => {},
    decide: async (who, doc, list) =>
      who ? (list.find((p) => p.login === who.login)?.role ?? (who.login === doc.owner ? "owner" : null)) : null,
    permissions: async () => perms,
    activity: { add: async () => {}, mergeFellBack: async () => {} },
    config: {
      get: async (k) => (k === "max_file_mb" ? 100 : k === "max_project_gb" ? 5 : null),
    },
  };
  return {
    storage,
    blobs,
    directory,
    tabs: { count: () => 0, closeAll: () => {} },
    sandbox: async () => ({ ok: true }),
    ...(opts.render ? { render: opts.render } : {}),
    ...(opts.diskStorage ? { disk: { storage: () => opts.diskStorage! } } : {}),
    ...(opts.onProblem ? { onProblem: opts.onProblem } : {}),
    ...(opts.avatarOf ? { avatarOf: opts.avatarOf } : {}),
    descriptionKey: async () => "",
    sites: { forget: async () => {} },
    timing: { idleMs: 60_000, maxMs: 300_000, writeDelay: 60_000, fileDelay: 60_000, holdMs: opts.holdMs ?? 0 },
    background: (p) => void opts.bg?.push(p),
    log: () => {},
  };
}

function makeSockets() {
  const socks = new Map<TabSocket, Tab>();
  const sockets: Sockets<TabSocket> = {
    all: () => [...socks.keys()],
    tabOf: (s) => socks.get(s) ?? null,
    keep: (s, t) => void socks.set(s, t),
  };
  return { socks, sockets };
}

type HttpProtoScenario = "httpStartStoredFilesAndDoc" | "httpLiveRenderUndoAndTree";

defineOracle<{ scenario: HttpProtoScenario }, { scenario: HttpProtoScenario }, null>({
  id: "room.http-protocol",
  owns: ["document/api/http.ts"],
  law: {
    id: "room.http-protocol.law",
    statement:
      "Document HTTP enforces /api/doc, /api/start, /api/files metadata, /api/stored If-Match/only/viewer/415/syntax checks, /doc nested relativeUrl redirects and blob/source headers, live tab ranking & declined handling, render path resolution & preview, open_page routing, undo/redo/turn-diff, pagesChanged dedup, and tree move/delete broadcasts.",
    authority: "document/api/http.ts",
  },
  histories: {
    fixed: [
      { name: "http-start-stored-files-and-doc", history: { scenario: "httpStartStoredFilesAndDoc" } },
      { name: "http-live-render-undo-and-tree", history: { scenario: "httpLiveRenderUndoAndTree" } },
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
        const passHdr = { [DOC_HEADERS.checked]: "files" };
        const ok = (cond: boolean, detail: string) => observe("check", { ok: cond, detail: cond ? "ok" : detail });

        if (plan.scenario == "httpStartStoredFilesAndDoc") {
          const storage = new MemoryStorage();
          const blobs = new MemoryBlobs();
          const host = new DocumentHost(
            makeDeps(storage, blobs, {
              avatarOf: (p) => `https://example.com/a/${p.id}.png`,
              holdMs: 5_000,
            })
          );
          await Effect.runPromise(
            host.create(
              "ada",
              "doc1",
              {
                "index.html": '<h1>Home</h1><img src="pic.png">',
                "sub/index.html": "<h1>Sub</h1>",
                "sub/deep/index.html": "<h1>Deep</h1>",
                "sub/deep/page.html": "<h1>Page</h1>",
                "my page.html": "<h1>My</h1>",
                "app.js": "export const x = 1;\n",
                "pic.png": new Uint8Array([1, 2, 3, 4]),
              },
              "index.html",
              { expires: null }
            )
          );

          // 1. GET /api/doc returns DocInfo with avatar, maxFileMb, and role-accurate canEdit.
          const docAda = await handleFast(host, new Request("https://example.com/api/doc", { headers: adaHdrs }));
          const infoAda = (await docAda.json()) as { userId: string; canEdit: boolean; avatar?: string; maxFileMb?: number };
          const docBo = await handleFast(host, new Request("https://example.com/api/doc", { headers: boHdrs }));
          const infoBo = (await docBo.json()) as { userId: string; canEdit: boolean };
          const docInfoOk =
            docAda.status == 200 &&
            infoAda.userId == "ada" &&
            infoAda.canEdit === true &&
            infoAda.avatar == "https://example.com/a/ada.png" &&
            infoAda.maxFileMb == 100 &&
            infoBo.userId == "bo" &&
            infoBo.canEdit === false;

          // 2. GET /api/start returns application/octet-stream (no-store), accurate canEdit, no recentExternalSaves initially,
          //    and includes recentExternalSaves right after an external save!
          const startAda = await handleFast(host, new Request("https://example.com/api/start", { headers: adaHdrs }));
          const decodedAda = decodeStart<Hello>(new Uint8Array(await startAda.arrayBuffer()));
          const startDoc = new Y.Doc();
          Y.applyUpdate(startDoc, decodedAda.state);
          const startBo = await handleFast(host, new Request("https://example.com/api/start", { headers: boHdrs }));
          const decodedBo = decodeStart<Hello>(new Uint8Array(await startBo.arrayBuffer()));
          const startOk =
            startAda.status == 200 &&
            startAda.headers.get("content-type") == "application/octet-stream" &&
            startAda.headers.get("cache-control") == "no-store" &&
            decodedAda.hello.type == "hello" &&
            decodedAda.hello.tree.canEdit === true &&
            !("recentExternalSaves" in decodedAda.hello) &&
            decodedBo.hello.tree.canEdit === false &&
            yFiles(startDoc).get("index.html")?.toString() == '<h1>Home</h1><img src="pic.png">';

          // 3. host.call(c => c.files()) and POST /api/operations/read on a non-image binary verify fileStats: kind, byte size, at, clean MIME type.
          await Effect.runPromise(host.write({ "blob.bin": new Uint8Array([7, 8, 9]) }, [], { login: "ada" }));
          const filesRes = (await Effect.runPromise(host.call((c) => c.files())))!;
          const fIdx = filesRes.files.find((f) => f.path == "index.html");
          const fPic = filesRes.files.find((f) => f.path == "pic.png");
          const readBinRes = await handleFast(
            host,
            new Request("https://example.com/api/operations/read", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "blob.bin" }),
            })
          );
          const readBinText = await readBinRes.text();
          // External save with holdMs > 0 shows up in /api/start hello.recentExternalSaves!
          await Effect.runPromise(
            host.write({ "app.js": "export const x = 1;\n// ext\n" }, [], { login: "ada", via: "a shared agent (Bridge)", grant: "g1" })
          );
          const startExt = await handleFast(host, new Request("https://example.com/api/start", { headers: adaHdrs }));
          const helloExt = decodeStart<Hello>(new Uint8Array(await startExt.arrayBuffer())).hello;
          const filesApiOk =
            fIdx?.kind == "text" &&
            fIdx.size == enc('<h1>Home</h1><img src="pic.png">').length &&
            fIdx.type == "text/html" &&
            fPic?.kind == "file" &&
            fPic.size == 4 &&
            typeof fPic.at == "number" &&
            fPic.type == "image/png" &&
            readBinRes.status == 200 &&
            readBinText.includes("application/octet-stream") &&
            Boolean(helloExt.recentExternalSaves && "app.js" in helloExt.recentExternalSaves);

          // 4. GET/PUT /api/stored/*: bad path 400 ("Bad path"), missing 404 ("Not found"), application/octet-stream,
          //    viewer 403, stale If-Match 412 (no ETag), clean PUT (no problems key), broken PUT with weak ETag (problems), binary 415.
          const badStoredGet = await handleFast(host, new Request("https://example.com/api/stored/.secret", { headers: adaHdrs }));
          const missStoredGet = await handleFast(host, new Request("https://example.com/api/stored/missing.txt", { headers: adaHdrs }));
          const badStoredPut = await handleFast(
            host,
            new Request("https://example.com/api/stored/.secret", { method: "PUT", headers: adaHdrs, body: "x" })
          );
          const viewerStoredPut = await handleFast(
            host,
            new Request("https://example.com/api/stored/app.js", { method: "PUT", headers: boHdrs, body: "const a = 1;" })
          );
          const storedJs = await handleFast(host, new Request("https://example.com/api/stored/app.js", { headers: adaHdrs }));
          const jsEtag = storedJs.headers.get("etag") ?? "";
          const stalePut = await handleFast(
            host,
            new Request("https://example.com/api/stored/app.js", {
              method: "PUT",
              headers: { ...adaHdrs, "if-match": '"wrong-etag"' },
              body: "const a = 2;",
            })
          );
          const cleanPut = await handleFast(
            host,
            new Request("https://example.com/api/stored/app.js", {
              method: "PUT",
              headers: { ...adaHdrs, "if-match": jsEtag },
              body: "export const x = 2;\n",
            })
          );
          const cleanJson = (await cleanPut.json()) as { ok: boolean; problems?: unknown };
          const cleanEtag = cleanPut.headers.get("etag") ?? "";
          const weakPut = await handleFast(
            host,
            new Request("https://example.com/api/stored/app.js", {
              method: "PUT",
              headers: { ...adaHdrs, "if-match": `W/${cleanEtag}` },
              body: "function f( { \n const = ;\n",
            })
          );
          const weakJson = (await weakPut.json()) as { ok: boolean; problems?: { path: string }[] };
          const binPut415 = await handleFast(
            host,
            new Request("https://example.com/api/stored/pic.png", { method: "PUT", headers: adaHdrs, body: "not-text" })
          );
          const storedOk =
            badStoredGet.status == 400 &&
            (await badStoredGet.text()) == "Bad path" &&
            missStoredGet.status == 404 &&
            (await missStoredGet.text()) == "Not found" &&
            badStoredPut.status == 400 &&
            viewerStoredPut.status == 403 &&
            (await viewerStoredPut.text()).includes("only view") &&
            storedJs.status == 200 &&
            storedJs.headers.get("content-type") == "application/octet-stream" &&
            storedJs.headers.get("cache-control") == "no-store" &&
            jsEtag.startsWith('"') &&
            stalePut.status == 412 &&
            stalePut.headers.get("etag") === jsEtag &&
            cleanPut.status == 200 &&
            cleanJson.ok === true &&
            !("problems" in cleanJson) &&
            cleanEtag != jsEtag &&
            weakPut.status == 200 &&
            weakPut.headers.get("etag") != cleanEtag &&
            weakJson.ok === true &&
            (weakJson.problems?.length ?? 0) >= 1 &&
            weakJson.problems![0]!.path == "app.js" &&
            binPut415.status == 415 &&
            binPut415.headers.get("etag") === null;

          // 5. Open-room GET /doc/*: nested relativeUrl redirects (/doc/sub/deep, /doc/sub/deep/, /doc/sub/deep/page, /doc/my%20page),
          //    304, 206, X-Erga-Source: room, X-Erga-Blob, invalid/missing 404 ("Not found"), plus raw stored binary (no-blobs) X-Erga-Source: stored.
          const rSubSlash = await handleFast(host, new Request("https://example.com/doc/sub/?q=1", { headers: passHdr }));
          const rDeepNoSlash = await handleFast(host, new Request("https://example.com/doc/sub/deep", { headers: passHdr }));
          const rDeepSlash = await handleFast(host, new Request("https://example.com/doc/sub/deep/", { headers: passHdr }));
          const rDeepPage = await handleFast(host, new Request("https://example.com/doc/sub/deep/page", { headers: passHdr }));
          const rEncoded = await handleFast(host, new Request("https://example.com/doc/my%20page", { headers: passHdr }));
          const rIdx = await handleFast(host, new Request("https://example.com/doc/", { headers: passHdr }));
          const idxEtag = rIdx.headers.get("etag") ?? "";
          const r304 = await handleFast(
            host,
            new Request("https://example.com/doc/index.html", { headers: { ...passHdr, "if-none-match": idxEtag } })
          );
          const r206 = await handleFast(
            host,
            new Request("https://example.com/doc/index.html", { headers: { ...passHdr, range: "bytes=0-3" } })
          );
          const rBlob = await handleFast(host, new Request("https://example.com/doc/pic.png", { headers: passHdr }));
          const rBad = await handleFast(host, new Request("https://example.com/doc/.hidden", { headers: passHdr }));
          const rMiss = await handleFast(host, new Request("https://example.com/doc/nope.txt", { headers: passHdr }));
          // Raw stored file on a blobless open host verifies X-Erga-Source: stored on open-room /doc/*.
          const rawHost = new DocumentHost(makeDeps(new MemoryStorage(), undefined));
          await Effect.runPromise(
            rawHost.create("ada", "doc1", { "index.html": "<p>a</p>", "raw.bin": new Uint8Array([4, 5]) }, "index.html", { expires: null })
          );
          await Effect.runPromise(rawHost.admit(new Request("https://example.com/api/doc", { headers: adaHdrs })));
          const rStored = await handleFast(rawHost, new Request("https://example.com/doc/raw.bin", { headers: passHdr }));
          const openDocOk =
            rSubSlash.status == 302 &&
            rSubSlash.headers.get("location") == "index.html?q=1" &&
            rSubSlash.headers.get("cache-control") == "no-store" &&
            rDeepNoSlash.status == 302 &&
            rDeepNoSlash.headers.get("location") == "deep/index.html" &&
            rDeepSlash.status == 302 &&
            rDeepSlash.headers.get("location") == "index.html" &&
            rDeepPage.status == 302 &&
            rDeepPage.headers.get("location") == "page.html" &&
            rEncoded.status == 302 &&
            rEncoded.headers.get("location") == "my%20page.html" &&
            rIdx.status == 200 &&
            rIdx.headers.get("server-timing")?.includes('desc="room ') === true &&
            r304.status == 304 &&
            r206.status == 206 &&
            (await r206.text()) == "<h1>" &&
            rBlob.status == 200 &&
            rBlob.headers.get("x-erga-blob") != null &&
            rBlob.headers.get("cache-control") == "no-cache" &&
            rStored.status == 200 &&
            rStored.headers.get("server-timing")?.includes('desc="stored ') === true &&
            rBad.status == 404 &&
            (await rBad.text()) == "Not found" &&
            rMiss.status == 404 &&
            (await rMiss.text()) == "Not found";

          // 6. Single-file disk doc (`only`) refuses PUT /api/stored/* for other files (403) and sets tree.canEdit=false & single=true.
          const diskFiles = new MemoryStorage();
          await diskFiles.put(KEYS.file + "index.html", enc("<h1>Only</h1>"));
          const diskHost = new DocumentHost(makeDeps(new MemoryStorage(), undefined, { diskStorage: diskFiles }));
          await Effect.runPromise(diskHost.link("ada", "doc1", "index.html", { path: "/tmp/only.html", slug: "only", only: true }));
          const onlyOtherPut = await handleFast(
            diskHost,
            new Request("https://example.com/api/stored/other.html", { method: "PUT", headers: adaHdrs, body: "x" })
          );
          const onlyStart = await handleFast(diskHost, new Request("https://example.com/api/start", { headers: adaHdrs }));
          const onlyHello = decodeStart<Hello>(new Uint8Array(await onlyStart.arrayBuffer())).hello;
          const onlyTree = await Effect.runPromise(diskHost.call((c) => c.tree()));
          const onlyFiles = await Effect.runPromise(diskHost.call((c) => c.files()));
          const onlyOk =
            onlyOtherPut.status == 403 && onlyHello.tree.canEdit === false && onlyTree?.single === true && onlyFiles?.single === true;

          ok(
            docInfoOk && startOk && filesApiOk && storedOk && openDocOk && onlyOk,
            `httpStartStoredDoc failed: info=${docInfoOk} start=${startOk} files=${filesApiOk} stored=${storedOk} doc=${openDocOk} only=${onlyOk}`
          );
        } else {
          // httpLiveRenderUndoAndTree
          const storage = new MemoryStorage();
          const blobs = new MemoryBlobs();
          const { socks, sockets } = makeSockets();
          const problems: DeliveredProblem[] = [];
          const bg: Promise<unknown>[] = [];
          const pagesLog: number[] = [];
          const rendered: { path: string; html: string; origin: string; preview: boolean }[] = [];
          const host = new DocumentHost(
            makeDeps(storage, blobs, {
              bg,
              pagesLog,
              onProblem: (p) => problems.push(p),
              render: async (job) => {
                rendered.push({ path: job.path, html: job.html, origin: job.origin, preview: !!job.req.preview });
                return {
                  errors: ["TypeError: boom (https://example.com/doc/index.html:2)"],
                  value: job.html,
                  shots: [{ data: "AA==", type: "image/png", width: 100, height: 100, at: 0 }],
                };
              },
            }),
            sockets
          );
          await Effect.runPromise(
            host.create(
              "ada",
              "doc1",
              {
                "index.html": '<!doctype html><title>T</title><h1>Main</h1><link rel="stylesheet" href="a.css">',
                "abs.html": '<h1>Abs</h1><a href="https://example.com">x</a><a href="/root">y</a><a href="#sec">z</a>',
                "blog.html": "<h1>Blog</h1><style>.x{background:url(bg.png)}</style>",
                "plain.html": "<p>No title or head</p>",
                "app.js": "export const a = 1;\n",
              },
              "index.html",
              { expires: null }
            )
          );

          // 1. Live with 0 tabs returns 400 immediately; open_page 0-tab (index vs subpage, URL format), non-page & missing -> 400; invalid /api/live JSON -> 400.
          const live0 = await handleFast(
            host,
            new Request("https://example.com/api/operations/page_log", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ kind: "console" }),
            })
          );
          const live0Text = await live0.text();
          const open0Blog = await handleFast(
            host,
            new Request("https://example.com/api/operations/open_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "blog?edit" }),
            })
          );
          const open0BlogText = await open0Blog.text();
          const open0Index = await handleFast(
            host,
            new Request("https://example.com/api/operations/open_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "" }),
            })
          );
          const open0IndexText = await open0Index.text();
          const openNonPage = await handleFast(
            host,
            new Request("https://example.com/api/operations/open_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "app.js" }),
            })
          );
          const openMiss = await handleFast(
            host,
            new Request("https://example.com/api/operations/open_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "no-such-page" }),
            })
          );
          const badLivePayload = await handleFast(
            host,
            new Request("https://example.com/api/live", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ wrong: 1 }),
            })
          );
          const badLiveJson = (await badLivePayload.json()) as { ok: boolean; error?: string };
          const zeroTabOk =
            live0.status == 400 &&
            live0Text.includes("no editor tab open") &&
            open0Blog.status == 200 &&
            open0BlogText.includes("/ada/doc/blog") &&
            open0Index.status == 200 &&
            open0IndexText.includes("/ada/doc (") &&
            !open0IndexText.includes("/ada/doc/") &&
            openNonPage.status == 400 &&
            openMiss.status == 400 &&
            badLivePayload.status == 400 &&
            badLiveJson.ok === false &&
            Boolean(badLiveJson.error);

          // 2. Attach 2 tabs for Ada: open_page (1 tab exact path vs 2 tabs clean path) & live ranking.
          const opened = (await Effect.runPromise(host.admit(new Request("https://example.com/api/doc", { headers: adaHdrs }))))!;
          const msgs1: Record<string, unknown>[] = [];
          const msgs2: Record<string, unknown>[] = [];
          let onLiveMsg: ((id: string) => void) | null = null;
          const nextLiveId = () => new Promise<string>((r) => (onLiveMsg = r));
          const ws1: TabSocket = {
            send: (m) => {
              const parsed = typeof m == "string" ? JSON.parse(m) : m;
              msgs1.push(parsed);
              if (parsed && typeof parsed == "object" && (parsed as { type?: string }).type == "live") {
                const cb = onLiveMsg;
                onLiveMsg = null;
                cb?.((parsed as { id: string }).id);
              }
            },
            close: () => {},
          };
          const ws2: TabSocket = { send: (m) => msgs2.push(typeof m == "string" ? JSON.parse(m) : m), close: () => {} };
          socks.set(ws1, { id: "t1", readOnly: false, epoch: opened.room.epoch, person: { id: "ada", name: "Ada" }, events: true });
          host.participants.join(ws1);
          const open1 = await handleFast(
            host,
            new Request("https://example.com/api/operations/open_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "blog.html" }),
            })
          );
          const open1Text = await open1.text();
          socks.set(ws2, { id: "t2", readOnly: false, epoch: opened.room.epoch, person: { id: "ada", name: "Ada" }, events: true });
          host.participants.join(ws2);
          const open2 = await handleFast(
            host,
            new Request("https://example.com/api/operations/open_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "blog#edit" }),
            })
          );
          const open2Text = await open2.text();

          const livePayload = (text: string) =>
            JSON.stringify({
              console: { entries: [{ level: "log", text, source: "page", count: 1, first: 1, last: 1 }], matched: 1, total: 1, dropped: 0 },
            });

          // Live race A: focused tab (rank: 2) wins immediately without waiting for tab 2!
          const focusIdP = nextLiveId();
          const liveFocusP = Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/operations/page_log", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ kind: "console" }),
              })
            )
          );
          const focusIdGot = await awaitTimeout(focusIdP, 400);
          let liveFocusText = "";
          let liveReplyOk = false;
          if (focusIdGot.done) {
            const lr = await handleFast(
              host,
              new Request("https://example.com/api/live", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ id: focusIdGot.value, value: livePayload("focused-win"), rank: 2 }),
              })
            );
            liveReplyOk = ((await lr.json()) as { ok?: boolean }).ok === true;
            const focusRes = await awaitTimeout(liveFocusP, 400);
            if (focusRes.done) liveFocusText = await focusRes.value.text();
          }

          // Live race B: tab 1 declines (rank: 2, declined: true) must NOT resolve early; tab 2 accepts (rank: 0) -> non-declined wins!
          const decIdP = nextLiveId();
          let decDone = false;
          const liveDecP = Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/operations/page_log", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ kind: "console" }),
              })
            )
          ).then((r) => {
            decDone = true;
            return r;
          });
          const decIdGot = await awaitTimeout(decIdP, 400);
          let liveDecText = "";
          let decEarlyEnded = false;
          if (decIdGot.done) {
            await handleFast(
              host,
              new Request("https://example.com/api/live", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ id: decIdGot.value, value: livePayload("declined-val"), rank: 2, declined: true }),
              })
            );
            for (let i = 0; i < 6; i++) await new Promise<void>((r) => setImmediate(r));
            decEarlyEnded = decDone;
            await handleFast(
              host,
              new Request("https://example.com/api/live", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ id: decIdGot.value, value: livePayload("accepted-bg"), rank: 0 }),
              })
            );
            const decRes = await awaitTimeout(liveDecP, 400);
            if (decRes.done) liveDecText = await decRes.value.text();
          }
          const liveAndOpenOk =
            open1Text.includes("Opened blog.html") &&
            !open1Text.includes("in all") &&
            open2Text.includes("in all 2 of their tabs") &&
            msgs2.some((m) => m.type == "open" && m.path == "blog.html") &&
            liveReplyOk &&
            liveFocusText.includes("focused-win") &&
            !decEarlyEnded &&
            liveDecText.includes("accepted-bg");

          // 3. Origin preservation across internal `http://doc` and `.invalid` operations, plus render default/clean/non-page/preview/missing!
          await handleFast(
            host,
            new Request("http://doc/api/operations/read", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "app.js" }),
            })
          );
          await handleFast(
            host,
            new Request("https://internal.invalid/api/operations/read", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "app.js" }),
            })
          );
          await Effect.runPromise(
            host.write({ "index.html": '<!doctype html><title>T</title><h1>Main1</h1><link rel="stylesheet" href="a.css">' }, [], {
              login: "ada",
              via: "a shared agent (Bridge)",
              grant: "g1",
            })
          );
          const renderDefault = await handleFast(
            host,
            new Request("https://example.com/api/operations/eval_in_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ expression: "1" }),
            })
          );
          await Promise.all(bg.splice(0));
          for (let i = 0; i < 4 && problems.length == 0; i++) await new Promise<void>((r) => setImmediate(r));
          const problemsAfterLive = problems.length;
          const renderCleanPath = await handleFast(
            host,
            new Request("https://example.com/api/operations/view_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "blog" }),
            })
          );
          await Promise.all(bg.splice(0));
          const problemsAfterBlog = problems.length;
          const renderPrev = await handleFast(
            host,
            new Request("https://example.com/api/operations/view_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "index.html", edits: [{ oldText: "Main1", newText: "Previewed" }] }),
            })
          );
          await Promise.all(bg.splice(0));
          const renderBadPrev = await handleFast(
            host,
            new Request("https://example.com/api/operations/view_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "index.html", edits: [{ oldText: "NOT_PRESENT", newText: "X" }] }),
            })
          );
          const renderNonPage = await handleFast(
            host,
            new Request("https://example.com/api/operations/view_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "app.js" }),
            })
          );
          const renderMissing = await handleFast(
            host,
            new Request("https://example.com/api/operations/view_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "missing.html" }),
            })
          );
          const roomStillMain = (await host.roomText("index.html"))?.toString().includes("Main1") === true;
          const renderOk =
            renderDefault.status == 200 &&
            rendered[0]?.path == "index.html" &&
            rendered[0]?.origin == "https://example.com" &&
            problemsAfterLive >= 1 &&
            renderCleanPath.status == 200 &&
            rendered[1]?.path == "blog.html" &&
            renderPrev.status == 200 &&
            rendered.at(-1)?.preview === true &&
            rendered.at(-1)?.html.includes("Previewed") === true &&
            problems.length == problemsAfterBlog &&
            roomStillMain &&
            (await renderBadPrev.text()).includes("Nothing was rendered") &&
            (await renderNonPage.text()).includes("no page") &&
            (await renderMissing.text()).includes("no page");

          // 4. Work API: empty turn-diff, agent write + turn-done -> undoable, turn-diff, undo, redo, undo-turn.
          const emptyDiff = (await (
            await handleFast(host, new Request("https://example.com/api/turn-diff", { headers: adaHdrs }))
          ).json()) as {
            diff: string;
          };
          const agentHdrs = {
            ...adaHdrs,
            [DOC_HEADERS.via]: JSON.stringify("their agent"),
            [DOC_HEADERS.turn]: "turn-1",
            "content-type": "application/json",
          };
          await handleFast(
            host,
            new Request("https://example.com/api/operations/write", {
              method: "POST",
              headers: agentHdrs,
              body: JSON.stringify({
                path: "index.html",
                content: '<!doctype html><title>T</title><h1>EditedByAgent</h1><link rel="stylesheet" href="a.css">',
              }),
            })
          );
          await handleFast(host, new Request("https://example.com/api/turn-done", { method: "POST", headers: agentHdrs }));
          const undoable = (await (await handleFast(host, new Request("https://example.com/api/undo", { headers: adaHdrs }))).json()) as {
            count: number;
            turn: { version: string } | null;
          };
          const turnDiff = (await (
            await handleFast(host, new Request("https://example.com/api/turn-diff", { headers: adaHdrs }))
          ).json()) as {
            diff: string;
          };
          await handleFast(host, new Request("https://example.com/api/undo", { method: "POST", headers: adaHdrs }));
          const afterUndo = (await host.roomText("index.html"))?.toString() ?? "";
          await handleFast(host, new Request("https://example.com/api/redo", { method: "POST", headers: adaHdrs }));
          const afterRedo = (await host.roomText("index.html"))?.toString() ?? "";
          const undoTurn = (await (
            await handleFast(host, new Request("https://example.com/api/undo-turn", { method: "POST", headers: adaHdrs }))
          ).json()) as { undone: number };
          const afterUndoTurn = (await host.roomText("index.html"))?.toString() ?? "";
          const workApiOk =
            emptyDiff.diff == "" &&
            undoable.count >= 1 &&
            undoable.turn != null &&
            turnDiff.diff.includes("EditedByAgent") &&
            afterUndo.includes("Main") &&
            afterRedo.includes("EditedByAgent") &&
            undoTurn.undone >= 1 &&
            afterUndoTurn.includes("Main");

          // 5. entries() title/head/relative (plain.html has neither title nor head), pagesChanged dedup (non-page doesn't trigger),
          //    moves 50-cap, non-delete doesn't emit deleted, delete on waiting upload triggers unwait + uploads broadcast, badTreeOp 400, rename ok.
          const tree0 = (await Effect.runPromise(host.call((c) => c.tree())))!;
          const idxEntry = tree0.entries.find((e) => e.path == "index.html");
          const absEntry = tree0.entries.find((e) => e.path == "abs.html");
          const blogEntry = tree0.entries.find((e) => e.path == "blog.html");
          const plainEntry = tree0.entries.find((e) => e.path == "plain.html");
          const jsEntry = tree0.entries.find((e) => e.path == "app.js");
          await Promise.all(bg.splice(0));
          const pagesCountBefore = pagesLog.length;
          // Adding a non-page file must NOT call setPages (page count unchanged), while adding a page DOES!
          await Effect.runPromise(host.write({ "note.txt": "hi" }, [], { login: "ada" }));
          await Promise.all(bg.splice(0));
          const unchangedOnNonPage = pagesLog.length == pagesCountBefore;
          await Effect.runPromise(host.write({ "m0.html": "<h1>M</h1>" }, [], { login: "ada" }));
          await Promise.all(bg.splice(0));
          const incrementedOnPage = pagesLog.length == pagesCountBefore + 1 && pagesLog.at(-1) == 5;
          const deletedCountBeforeMoves = msgs1.filter((m) => m.type == "tree" && "deleted" in m).length;
          for (let i = 0; i < 52; i++) {
            await Effect.runPromise(host.call((c) => c.treeOp({ op: "move", from: `m${i}.html`, to: `m${i + 1}.html` }, { login: "ada" })));
          }
          const noDeletedOnMoves = msgs1.filter((m) => m.type == "tree" && "deleted" in m).length == deletedCountBeforeMoves;
          const treeMoved = (await Effect.runPromise(host.call((c) => c.tree())))!;
          // Queue wait-del.bin and delete it via treeOp -> unwait returns true & broadcasts uploads!
          await Effect.runPromise(
            host.write(
              { "wait-del.bin": { hash: "c".repeat(64), size: 5, at: 1 } },
              [],
              { login: "ada" },
              { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
            )
          );
          const uploadsMsgsBeforeDel = msgs1.filter((m) => m.type == "uploads").length;
          const delWaitRes = await Effect.runPromise(host.call((c) => c.treeOp({ op: "delete", path: "wait-del.bin" }, { login: "ada" })));
          const uploadsMsgsAfterWaitDel = msgs1.filter((m) => m.type == "uploads").length;
          const delPageRes = await Effect.runPromise(host.call((c) => c.treeOp({ op: "delete", path: "m52.html" }, { login: "ada" })));
          const noSpuriousUploadsOnNonWaitDel = msgs1.filter((m) => m.type == "uploads").length == uploadsMsgsAfterWaitDel;
          await Promise.all(bg.splice(0));
          const badTreeOp = await Effect.runPromise(host.call((c) => c.treeOp({ op: "delete", path: "index.html" }, { login: "ada" })));
          const renameRes = await Effect.runPromise(
            host.call((c) => c.rename({ id: "ada", name: "Ada" }, { title: "New Name", slug: "new-name" }))
          );
          const treeAndRenameOk =
            idxEntry?.title == "Main1" &&
            idxEntry?.relative === true &&
            absEntry?.relative === false &&
            blogEntry?.relative === true &&
            plainEntry?.title === undefined &&
            !("head" in (plainEntry ?? {})) &&
            jsEntry?.type == "file" &&
            unchangedOnNonPage &&
            incrementedOnPage &&
            pagesLog.at(-1) == 4 &&
            noDeletedOnMoves &&
            treeMoved.moved.length == 50 &&
            treeMoved.moved[0]?.from == "m2.html" &&
            msgs1.some((m) => m.type == "tree" && !!m.moved) &&
            msgs1.some((m) => m.type == "tree" && typeof m.pages == "number") &&
            delWaitRes?.ok === true &&
            uploadsMsgsAfterWaitDel > uploadsMsgsBeforeDel &&
            noSpuriousUploadsOnNonWaitDel &&
            delPageRes?.ok === true &&
            msgs1.some((m) => m.type == "tree" && m.deleted == "m52.html") &&
            badTreeOp?.ok === false &&
            badTreeOp?.status == 400 &&
            renameRes?.ok === true &&
            msgs1.some((m) => m.type == "name");

          // 6. No-render host returns clear browser-binding message.
          const noRenderHost = new DocumentHost(makeDeps(new MemoryStorage(), undefined));
          await Effect.runPromise(noRenderHost.create("ada", "doc1", { "index.html": "<p>x</p>" }, "index.html", { expires: null }));
          const noRenderRes = await handleFast(
            noRenderHost,
            new Request("https://example.com/api/operations/view_page", {
              method: "POST",
              headers: { ...adaHdrs, "content-type": "application/json" },
              body: JSON.stringify({ path: "index.html" }),
            })
          );
          const noRenderOk = (await noRenderRes.text()).includes("no browser");

          ok(
            zeroTabOk && liveAndOpenOk && renderOk && workApiOk && treeAndRenameOk && noRenderOk,
            `live/ops failed: z=${zeroTabOk} lo=${liveAndOpenOk} ren=${renderOk} work=${workApiOk} tr=${treeAndRenameOk} nr=${noRenderOk}`
          );
        }
      },
    },
  ],
  check: (_plan, trace) => {
    const c = trace.find((o) => o.checkpoint == "check")?.value as { ok: boolean; detail: string } | undefined;
    if (!c) return violation("room.http-protocol.law", "check", "missing check observation");
    return c.ok ? pass : violation("room.http-protocol.law", "check", c.detail, { actual: c, expected: { ok: true } });
  },
  calibrations: [
    {
      name: "catches-stale-if-match-accepted",
      law: "room.http-protocol.law",
      history: "http-start-stored-files-and-doc",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "check" ? { ...o, value: { ok: false, detail: "stale PUT accepted" } } : o)),
    },
  ],
  determinism: true,
});
