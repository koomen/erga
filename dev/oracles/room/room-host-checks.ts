// Deep checks for document/api/host.ts (cold storedFile, DocumentHost lifecycle, views, titles, problems, disk link, versions).

import * as Effect from "effect/Effect";
import { DOC_HEADERS } from "../../../contracts/http/document.ts";
import { MERGE_FELL_BACK } from "../../../contracts/room/socket.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import type { DocumentInfo } from "../../../document/life/document.ts";
import type { TabSocket } from "../../../document/room/participants.ts";
import { isBlobRef } from "../../../document/store/blobs.ts";
import { KEYS } from "../../../document/store/storage.ts";
import { sha256Hex } from "../../../shared/bytes.ts";
import type { DeliveredProblem } from "../../../shared/problem-hold.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import {
  adaHdrs,
  agentHdrs,
  assertEq,
  assertTrue,
  enc,
  handleFast,
  makeRichDeps,
  makeSockets,
  parseJsonMsgs,
} from "./room-http-harness.ts";

export async function checkHostLifecycleAndCold(): Promise<void> {
  // 1. Cold storedFile paths on a fresh DocumentHost sharing populated storage & blobs (room NOT open!)
  const storage = new MemoryStorage();
  const blobs = new MemoryBlobs();
  const seeder = new DocumentHost(
    makeRichDeps(storage, blobs, {
      perms: [
        { login: "ada", role: "owner" },
        { login: "bo", role: "viewer" },
      ],
    })
  );
  await Effect.runPromise(
    seeder.create(
      "ada",
      "doc1",
      {
        "index.html": "<h1>ColdHome</h1>",
        "other.html": "<h1>ColdOther</h1>",
        "sub/index.html": "<h1>ColdSub</h1>",
        "pic.png": new Uint8Array([1, 2, 3, 4]),
      },
      "index.html",
      { expires: null }
    )
  );
  // Also add a non-blob raw file in storage and seed KEYS.view so cold.viewed() stays closed!
  await storage.put(KEYS.file + "raw.txt", enc("abcdef"));
  await Effect.runPromise(seeder.viewed());

  const passHdr = { [DOC_HEADERS.checked]: "files" };
  const cold = new DocumentHost(
    makeRichDeps(storage, blobs, {
      perms: [
        { login: "ada", role: "owner" },
        { login: "bo", role: "viewer" },
      ],
    })
  );
  assertEq(cold.isOpen(), false, "cold starts closed");

  // viewed() while closed stays closed and returns ViewGreet
  const greeted = await Effect.runPromise(cold.viewed());
  assertTrue(greeted != null && typeof greeted.ver === "string" && greeted.ver.length > 0, "viewed() returns greet");
  assertEq(cold.isOpen(), false, "viewed() keeps doc closed");

  // roleOf & view (anon without anyone -> role: null; anon with anyone -> full answer; owner -> role: owner)
  assertEq(await Effect.runPromise(cold.roleOf({ login: "ada" })), "owner", "roleOf ada");
  assertEq(await Effect.runPromise(cold.roleOf({ login: "bo" })), "viewer", "roleOf bo");
  assertEq(await Effect.runPromise(cold.roleOf({ login: "stranger" })), null, "roleOf stranger");
  const vAnonDenied = await Effect.runPromise(cold.view(null, { page: "" }));
  assertTrue(vAnonDenied != null && vAnonDenied.role === null && vAnonDenied.name === null && !("file" in vAnonDenied), "view anon denied");
  const vAnonPublic = await Effect.runPromise(cold.view(null, { page: "", anyone: true }));
  assertTrue(vAnonPublic != null && "file" in vAnonPublic && vAnonPublic.file === "index.html", "view anyone public");
  const vOwner = await Effect.runPromise(cold.view({ login: "ada" }, { page: "other" }));
  assertTrue(vOwner != null && vOwner.role === "owner" && "file" in vOwner && vOwner.file === "other.html", "view owner other");

  // Unauthorized request -> refused without opening room
  const unauth = await handleFast(
    cold.handle(
      new Request("https://example.com/doc/index.html", { headers: { [DOC_HEADERS.who]: JSON.stringify({ login: "stranger" }) } })
    )
  );
  assertEq(unauth.status, 403, "unauthorized stranger 403");
  assertEq(cold.isOpen(), false, "unauthorized keeps doc closed");

  // GET /doc/ (cold) -> 200 & stays closed
  const cRoot = await handleFast(cold.handle(new Request("https://example.com/doc/", { headers: passHdr })));
  assertEq(cRoot.status, 200, "cold GET /doc/ 200");
  assertEq(await cRoot.text(), "<h1>ColdHome</h1>", "cold GET /doc/ body");
  assertTrue((cRoot.headers.get("server-timing") ?? "").includes("stored"), "cold GET server-timing=stored");
  assertEq(cold.isOpen(), false, "cold GET /doc/ stays closed");

  // HEAD /doc/index.html (cold) -> 200 empty body & stays closed
  const cHead = await handleFast(cold.handle(new Request("https://example.com/doc/index.html", { method: "HEAD", headers: passHdr })));
  assertEq(cHead.status, 200, "cold HEAD 200");
  assertEq(await cHead.text(), "", "cold HEAD empty body");
  assertTrue((cHead.headers.get("content-type") ?? "").includes("text/html"), "cold HEAD ct");
  assertEq(cold.isOpen(), false, "cold HEAD stays closed");

  // Cold 304 & 206 Range
  const c304 = await handleFast(
    cold.handle(
      new Request("https://example.com/doc/index.html", { headers: { ...passHdr, "if-none-match": cRoot.headers.get("etag") ?? "" } })
    )
  );
  assertEq(c304.status, 304, "cold 304");
  const cRange = await handleFast(
    cold.handle(new Request("https://example.com/doc/raw.txt", { headers: { ...passHdr, range: "bytes=1-3" } }))
  );
  assertEq(cRange.status, 206, "cold 206");
  assertEq(await cRange.text(), "bcd", "cold 206 bytes");
  assertEq(cold.isOpen(), false, "cold 304/206 stay closed");

  // Cold blobPointer
  const cBlob = await handleFast(cold.handle(new Request("https://example.com/doc/pic.png", { headers: passHdr })));
  assertEq(cBlob.status, 200, "cold blob 200");
  assertEq(cBlob.headers.get("cache-control"), "no-cache", "cold blob cache-control");
  assertTrue(cBlob.headers.get("x-erga-blob") != null, "cold blob pointer header");
  assertEq(cold.isOpen(), false, "cold blob stays closed");

  // Cold clean page redirects (query + trailing slash)
  const cRedir = await handleFast(cold.handle(new Request("https://example.com/doc/other?q=7", { headers: passHdr })));
  assertEq(cRedir.status, 302, "cold /doc/other 302");
  assertEq(cRedir.headers.get("location"), "other.html?q=7", "cold /doc/other location+query");
  assertEq(cRedir.headers.get("cache-control"), "no-store", "cold 302 cache-control");
  const cSub = await handleFast(cold.handle(new Request("https://example.com/doc/sub/", { headers: passHdr })));
  assertEq(cSub.status, 302, "cold /doc/sub/ 302");
  assertEq(cSub.headers.get("location"), "index.html", "cold /doc/sub/ location");
  assertEq(cold.isOpen(), false, "cold redirects stay closed");

  // Cold 404: bad path & missing file
  const cBad = await handleFast(cold.handle(new Request("https://example.com/doc/..%2Fsecret", { headers: passHdr })));
  assertEq(cBad.status, 404, "cold bad path 404");
  assertEq(await cBad.text(), "Not found", "cold bad path body");
  assertEq(cBad.headers.get("content-type"), "text/plain; charset=utf-8", "cold 404 content-type");
  const cMiss = await handleFast(cold.handle(new Request("https://example.com/doc/nope.html", { headers: passHdr })));
  assertEq(cMiss.status, 404, "cold missing 404");
  assertEq(await cMiss.text(), "Not found", "cold missing body");
  assertEq(cold.isOpen(), false, "cold 404s stay closed");

  // Cold GET /doc/ when index file missing in storage -> 404 (raw empty -> notFound branch)
  const savedIndex = await storage.get<Uint8Array>(KEYS.file + "index.html");
  await storage.delete(KEYS.file + "index.html");
  const cNoIdx = await handleFast(cold.handle(new Request("https://example.com/doc/", { headers: passHdr })));
  assertEq(cNoIdx.status, 404, "cold missing index 404");
  assertEq(cold.isOpen(), false, "cold missing index stays closed");
  await storage.put(KEYS.file + "index.html", savedIndex);

  // Cold unwritten direct file -> bypasses storedFile and opens room!
  const coldUnwDirect = new DocumentHost(makeRichDeps(storage, blobs));
  await storage.put(KEYS.unwritten, ["index.html"]);
  const cUnwDirect = await handleFast(coldUnwDirect.handle(new Request("https://example.com/doc/index.html", { headers: passHdr })));
  assertEq(cUnwDirect.status, 200, "cold unwritten direct falls through to room");
  assertEq(coldUnwDirect.isOpen(), true, "cold unwritten direct opened room");

  // Cold unwritten trailing-slash redirect -> redirectPage(undefined) fetches KEYS.unwritten and opens room!
  const coldUnwSub = new DocumentHost(makeRichDeps(storage, blobs));
  await storage.put(KEYS.unwritten, ["sub/index.html"]);
  const cUnwSub = await handleFast(coldUnwSub.handle(new Request("https://example.com/doc/sub/", { headers: passHdr })));
  assertEq(cUnwSub.status, 302, "cold unwritten /doc/sub/ falls through to room 302");
  assertEq(coldUnwSub.isOpen(), true, "cold unwritten /doc/sub/ opened room");

  // Cold unwritten redirect candidate -> bypasses storedFile and opens room!
  await storage.put(KEYS.unwritten, ["other.html"]);
  const cUnwRedir = await handleFast(cold.handle(new Request("https://example.com/doc/other", { headers: passHdr })));
  assertEq(cUnwRedir.status, 302, "cold unwritten redirect falls through to room 302");
  assertEq(cold.isOpen(), true, "cold unwritten redirect opened room");

  // Cold without deps.blobs on blob ref -> falls through & opens room!
  const coldNoBlob = new DocumentHost(makeRichDeps(storage, undefined, { noBlobs: true }));
  await storage.delete(KEYS.unwritten);
  const cNoBlobRes = await handleFast(coldNoBlob.handle(new Request("https://example.com/doc/pic.png", { headers: passHdr })));
  assertEq(coldNoBlob.isOpen(), true, "cold blob without deps.blobs falls through to room");
  assertEq(cNoBlobRes.status, 404, "no-blob host cannot serve missing file bytes");

  // Cold GET with Upgrade header -> bypasses storedFile (opens room)
  const coldUpgrade = new DocumentHost(makeRichDeps(storage, blobs));
  await handleFast(
    coldUpgrade.handle(new Request("https://example.com/doc/index.html", { headers: { ...adaHdrs, upgrade: "websocket" } }))
  );
  assertEq(coldUpgrade.isOpen(), true, "Upgrade header bypasses storedFile");

  // Cold POST /doc/ -> bypasses storedFile
  const coldPost = new DocumentHost(makeRichDeps(storage, blobs));
  const postDoc = await handleFast(
    coldPost.handle(new Request("https://example.com/doc/index.html", { method: "POST", headers: adaHdrs }))
  );
  assertEq(coldPost.isOpen(), true, "POST bypasses storedFile");
  assertEq(postDoc.status, 404, "POST /doc/ 404 from http router");

  // 2. Non-existent doc: handle -> 404 "No such document", admit -> null, paths -> [], snapshot -> null, roomText -> null, call -> null, view -> null
  const emptyHost = new DocumentHost(makeRichDeps(new MemoryStorage(), new MemoryBlobs()));
  const noDocRes = await handleFast(emptyHost.handle(new Request("https://example.com/doc/", { headers: passHdr })));
  assertEq(noDocRes.status, 404, "non-existent doc 404");
  assertEq(await noDocRes.text(), "No such document", "non-existent doc text");
  assertEq(await Effect.runPromise(emptyHost.admit(new Request("https://example.com/api/doc"))), null, "admit missing doc null");
  assertEq(await Effect.runPromise(emptyHost.paths()), [], "paths missing doc []");
  assertEq(await Effect.runPromise(emptyHost.snapshot()), null, "snapshot missing doc null");
  assertEq(await emptyHost.roomText("index.html"), null, "roomText missing doc null");
  assertEq(await Effect.runPromise(emptyHost.call((c) => c.tree())), null, "call missing doc null");
  assertEq(await Effect.runPromise(emptyHost.view({ login: "ada" }, { page: "" })), null, "view missing doc null");

  // 3. Disk-linked doc (`info.disk` with `only: true`): bypasses storedFile, dir = disk.path, single = true
  const diskBacking = new MemoryStorage();
  await diskBacking.put(KEYS.file + "solo.html", enc("<h1>Solo</h1>"));
  const diskHost = new DocumentHost(makeRichDeps(new MemoryStorage(), undefined, { noBlobs: true, diskStorage: diskBacking }));
  await Effect.runPromise(diskHost.link("ada", "d-disk", "solo.html", { path: "/tmp/proj", slug: "proj", only: true }));
  const diskDoc = await handleFast(diskHost.handle(new Request("https://example.com/doc/", { headers: passHdr })));
  assertEq(diskHost.isOpen(), true, "disk doc bypasses storedFile");
  assertEq(await diskDoc.text(), "<h1>Solo</h1>", "disk doc serves from disk");
  const diskInfo = (await (await handleFast(diskHost.handle(new Request("https://example.com/api/doc", { headers: adaHdrs })))).json()) as {
    dir: string;
  };
  assertEq(diskInfo.dir, "/tmp/proj", "disk doc.dir uses info.disk.path");
  assertEq((await Effect.runPromise(diskHost.call((c) => c.tree())))?.single, true, "disk only sets single=true");

  // 4. DocumentHost rich lifecycle, callbacks, versions, snapshot, paths, admit, title, problems, render, unwait, viewChanged, onOpen uncut
  const s2 = new MemoryStorage();
  const b2 = new MemoryBlobs();
  const { socks, sockets } = makeSockets();
  const deliveredProblems: DeliveredProblem[] = [];
  const fellBack: string[] = [];
  const viewChangedIds: string[] = [];
  const logs: string[] = [];
  const bgPromises: Promise<unknown>[] = [];
  const renameCount = { n: 0 };
  const getCount = { n: 0 };
  let renameFailMsg: string | null = null;
  let permsFail = true; // First call during made() fails -> logged without breaking create!
  const renderSeenOwners: { owner?: string; id?: string }[] = [];

  let renderErrs = ["Uncaught ReferenceError: boom (https://example.com/doc/app.js:2:1)"];
  let renderPage: string | undefined;
  const host = new DocumentHost(
    makeRichDeps(s2, b2, {
      owner: "ada",
      perms: [
        { login: "ada", role: "owner" },
        { login: "bo", role: "viewer" },
      ],
      holdMs: 0,
      viewTellMs: 0,
      avatarOf: (p) => `https://example.com/a/${p.id}`,
      onProblem: (p) => deliveredProblems.push(p),
      fellBack,
      viewChanged: (id) => viewChangedIds.push(id),
      onRenameFail: () => renameFailMsg,
      onPermsFail: () => permsFail,
      logs,
      bgPromises,
      renameCount,
      getCount,
      render: async (job) => {
        renderSeenOwners.push({ owner: job.owner, id: job.id });
        return { errors: renderErrs, value: job.html, ...(renderPage ? { page: renderPage } : {}) };
      },
    }),
    sockets
  );
  await Effect.runPromise(
    host.create(
      "ada",
      "doc1",
      {
        "index.html": "<h1>Start</h1>",
        "app.js": "const a = 1;",
        "pic.png": new Uint8Array([7, 8, 9]),
      },
      "index.html",
      { expires: null }
    )
  );
  assertTrue(
    logs.some((l) => l.includes("couldn't read doc1's permissions")),
    "made() logs permissions failure"
  );
  permsFail = false;

  // paths() and snapshot() and versions API
  assertEq(await Effect.runPromise(host.paths()), ["app.js", "index.html", "pic.png"], "host.paths sorted");
  const snap = await Effect.runPromise(host.snapshot());
  assertTrue(snap != null && snap.index === "index.html", "snapshot index");
  assertEq(snap?.files["index.html"], "<h1>Start</h1>", "snapshot text as string");
  assertTrue(isBlobRef(snap?.files["pic.png"]), "snapshot blob as BlobRef");
  const vState = await Effect.runPromise(host.versionsState());
  assertTrue(vState != null && vState.versions.length >= 1, "versionsState non-empty");
  const v1 = await Effect.runPromise(host.version(1));
  assertTrue(v1 != null && v1.files.includes("index.html"), "version(1) files");
  assertEq(v1?.authors, ["ada"], "version(1) authors");
  assertEq(v1?.description, "First version", "version(1) description");
  const vf1 = await Effect.runPromise(host.versionFile(1, "index.html"));
  assertEq(vf1 ? new TextDecoder().decode(vf1) : null, "<h1>Start</h1>", "versionFile(1)");
  const curFiles = await Effect.runPromise(host.currentFiles());
  assertTrue(curFiles != null && curFiles.files.has("index.html"), "currentFiles()");

  // admit() with x-erga-person view vs edit & without x-erga-person
  const admView = (await Effect.runPromise(
    host.admit(
      new Request("https://example.com/api/doc", {
        headers: { [DOC_HEADERS.person]: JSON.stringify({ id: "bo", name: "Bo" }), [DOC_HEADERS.access]: "view" },
      })
    )
  ))!;
  assertEq(admView.participants.of({ id: "bo", name: "Bo" }).canEdit(), false, "admit view -> canEdit false");
  const admEdit = (await Effect.runPromise(
    host.admit(
      new Request("https://example.com/api/doc", {
        headers: { [DOC_HEADERS.person]: JSON.stringify({ id: "bo", name: "Bo" }), [DOC_HEADERS.access]: "edit" },
      })
    )
  ))!;
  assertEq(admEdit.participants.of({ id: "bo", name: "Bo" }).canEdit(), true, "admit edit -> canEdit true");
  await Effect.runPromise(host.admit(new Request("https://example.com/api/doc")));

  // naming.get caches info.name (2nd call skips directory.get); naming.set({ slug }) leaves room.title untouched; naming.set({ title }) sets & clears room.title using room h1 as fallback
  const getsBefore = getCount.n;
  await handleFast(host.handle(new Request("https://example.com/api/doc", { headers: adaHdrs })));
  const getsAfter1 = getCount.n;
  await handleFast(host.handle(new Request("https://example.com/api/doc", { headers: adaHdrs })));
  assertTrue(getsAfter1 > getsBefore && getCount.n === getsAfter1, "naming.get caches info.name");
  const vAnonCached = await Effect.runPromise(host.view(null, { page: "" }));
  assertEq(vAnonCached?.name?.address, "/ada/doc", "view anon includes cached info.name");
  const renSlug = await Effect.runPromise(host.call((c) => c.rename({ id: "ada", name: "Ada" }, { slug: "new-slug" })));
  assertEq(renSlug?.ok, true, "rename slug only ok");
  assertEq(admEdit.room.title, undefined, "rename slug only does not set room.title");
  await Effect.runPromise(host.call((c) => c.rename({ id: "ada", name: "Ada" }, { title: "FromRename" })));
  assertEq(admEdit.room.title, "FromRename", "rename title sets room.title");
  assertEq((await Effect.runPromise(host.viewed()))?.name?.title, "FromRename", "a reconnecting reader hears the current name");
  const renClear = await Effect.runPromise(host.call((c) => c.rename({ id: "ada", name: "Ada" }, { title: "" })));
  assertEq(admEdit.room.title, "", "rename clear title sets room.title to empty");
  assertTrue(renClear?.ok === true && renClear.name.title === "Start", "naming passes room h1 as fallback pageTitle");

  // Clearing a manual name reads the current paper even before its next directory sync.
  const paper = new DocumentHost(makeRichDeps(new MemoryStorage(), new MemoryBlobs()), makeSockets().sockets);
  const files = { "index.html": '<title>Wrapper</title><main data-typeset="main.typ"></main>', "main.typ": "= Paper" };
  await Effect.runPromise(paper.create("ada", "doc1", files, "index.html", { expires: null }));
  const rename = (title: string) => Effect.runPromise(paper.call((c) => c.rename({ id: "ada", name: "Ada" }, { title })));
  await rename("Pinned");
  const cleared = await rename("");
  assertTrue(cleared?.ok === true && !cleared.name.titleSet && cleared.name.title === "Paper", "clearing a manual name follows main.typ");

  // Join shell tab: test pending uploads broadcast on join + setTitle (success, duplicate no-op, clear, fail) + reportProblem + external edit file-edit + render errors
  const pendingHash = await sha256Hex(enc("waiting-file"));
  await Effect.runPromise(
    host.write(
      { "wait.bin": { hash: pendingHash, size: 12, at: 1 } },
      [],
      { login: "ada" },
      { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
    )
  );
  const sentShell: unknown[] = [];
  const wsShell: TabSocket = { send: (m) => sentShell.push(m), close: () => {} };
  socks.set(wsShell, {
    id: "sh1",
    readOnly: false,
    shell: true,
    epoch: admEdit.room.epoch,
    person: { id: "ada", name: "Ada" },
    events: true,
  });
  host.participants.join(wsShell);
  await new Promise((r) => setTimeout(r, 0));
  assertTrue(
    parseJsonMsgs(sentShell).some((m) => m.type === "uploads" && typeof m.files === "object"),
    "joined tab receives pending uploads"
  );

  // unwait on treeOp delete: deleting waiting path returns ok:true & broadcasts uploads; deleting absent non-wait returns ok:false & does not broadcast uploads
  sentShell.length = 0;
  const unwaitRes = await Effect.runPromise(host.call((c) => c.treeOp({ op: "delete", path: "wait.bin" }, { login: "ada" })));
  assertEq(unwaitRes?.ok, true, "unwait treeOp delete returns ok:true");
  assertTrue(
    parseJsonMsgs(sentShell).some((m) => m.type === "uploads"),
    "unwait broadcasts uploads after delete"
  );
  sentShell.length = 0;
  const noWaitRes = await Effect.runPromise(host.call((c) => c.treeOp({ op: "delete", path: "no-such-wait.bin" }, { login: "ada" })));
  assertEq(noWaitRes?.ok, false, "deleting absent non-wait returns ok:false");
  assertTrue(!parseJsonMsgs(sentShell).some((m) => m.type === "uploads"), "deleting absent non-wait does not broadcast uploads");

  // Shell title message -> sets title + broadcasts name + acks true; repeat same title is no-op; clear "" works; rename fail acks false + logs
  sentShell.length = 0;
  const renBefore = renameCount.n;
  await Effect.runPromise(host.participants.message(wsShell, JSON.stringify({ type: "title", id: 1, title: "Custom" })));
  assertEq(renameCount.n, renBefore + 1, "setTitle calls directory.rename");
  assertTrue(
    parseJsonMsgs(sentShell).some((m) => m.type === "title-ack" && m.id === 1 && m.ok === true),
    "title-ack 1 true"
  );
  assertTrue(
    parseJsonMsgs(sentShell).some((m) => m.type === "name"),
    "setTitle broadcasts name"
  );
  await Effect.runPromise(host.participants.message(wsShell, JSON.stringify({ type: "title", id: 2, title: "Custom" })));
  assertEq(renameCount.n, renBefore + 1, "repeat same title skips directory.rename");
  await Effect.runPromise(host.participants.message(wsShell, JSON.stringify({ type: "title", id: 20, title: "Custom2" })));
  assertEq(renameCount.n, renBefore + 2, "different non-empty title calls directory.rename");
  await Effect.runPromise(host.participants.message(wsShell, JSON.stringify({ type: "title", id: 3, title: "" })));
  assertEq(renameCount.n, renBefore + 3, "clear title calls directory.rename");
  await Effect.runPromise(host.participants.message(wsShell, JSON.stringify({ type: "title", id: 4, title: "" })));
  assertEq(renameCount.n, renBefore + 3, "repeat clear title skips directory.rename");
  renameFailMsg = "rename refused";
  await Effect.runPromise(host.participants.message(wsShell, JSON.stringify({ type: "title", id: 5, title: "FailTitle" })));
  assertTrue(
    parseJsonMsgs(sentShell).some((m) => m.type === "title-ack" && m.id === 5 && m.ok === false),
    "title-ack 5 false on error"
  );
  assertTrue(
    logs.some((l) => l.includes("couldn't rename doc1")),
    "takeTitle logs rename failure"
  );
  renameFailMsg = null;

  // Human edit emits NO file-edit; external broken JS edit emits file-edit with broken: ["app.js"]; then clean external edit updates lastAuthor + viewChanged + view broadcast
  sentShell.length = 0;
  await handleFast(
    host.handle(new Request("https://example.com/api/stored/index.html", { method: "PUT", headers: adaHdrs, body: "<h1>Human</h1>" }))
  );
  assertTrue(!parseJsonMsgs(sentShell).some((m) => m.type === "file-edit"), "human edit emits no file-edit");

  sentShell.length = 0;
  const extBroken = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/write", {
        method: "POST",
        headers: { ...agentHdrs("t-ext", "g-ext"), "content-type": "application/json" },
        body: JSON.stringify({ path: "app.js", content: "function (" }),
      })
    )
  );
  assertEq(extBroken.status, 200, "external broken edit 200");
  assertTrue(
    parseJsonMsgs(sentShell).some(
      (m) => m.type === "file-edit" && m.external === true && Array.isArray(m.broken) && m.broken.includes("app.js")
    ),
    "external broken edit broadcasts broken=[app.js]"
  );

  sentShell.length = 0;
  const extEdit = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/write", {
        method: "POST",
        headers: { ...agentHdrs("t-ext", "g-ext"), "content-type": "application/json" },
        body: JSON.stringify({ path: "app.js", content: "const a = 2;" }),
      })
    )
  );
  assertEq(extEdit.status, 200, "external edit 200");
  const msgsAfterExt = parseJsonMsgs(sentShell);
  assertTrue(
    msgsAfterExt.some((m) => m.type === "file-edit" && m.external === true && Array.isArray(m.paths) && m.paths.includes("app.js")),
    "external edit broadcasts file-edit"
  );
  await new Promise((r) => setTimeout(r, 0));
  const viewMsg = parseJsonMsgs(sentShell).find((m) => m.type === "view");
  assertTrue(
    viewMsg != null && typeof viewMsg.by === "string" && viewMsg.by.includes("ada") && typeof viewMsg.digests === "object",
    "view broadcast includes lastAuthor and digests"
  );
  assertTrue(viewChangedIds.includes("doc1"), "changedAfterQuiet calls viewChanged(doc1)");

  // diff_versions exercises versions.files (valid ref + missing ref) and versions.current
  const dvOk = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/diff_versions", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ from: "1" }),
      })
    )
  );
  assertEq(dvOk.status, 200, "diff_versions valid ref 200");
  const dvMiss = await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/diff_versions", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ from: "999" }),
      })
    )
  );
  assertEq(dvMiss.status, 400, "diff_versions missing ref 400");

  // render wrapper: uses access.owner() + non-preview reports error via onProblem, preview does NOT report error!
  await Effect.runPromise(
    host.setPermissions([
      { login: "newowner", role: "owner" },
      { login: "ada", role: "editor" },
    ])
  );
  deliveredProblems.length = 0;
  await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/eval_in_page", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ path: "index.html", expression: "1", edits: [{ oldText: "Human", newText: "Prev" }] }),
      })
    )
  );
  await Promise.allSettled(bgPromises);
  assertEq(renderSeenOwners[0], { owner: "newowner", id: "doc1" }, "render uses access.owner() and info.id");
  assertEq(deliveredProblems.length, 0, "preview render errors not reported");

  await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/eval_in_page", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ path: "index.html", expression: "1" }),
      })
    )
  );
  await Promise.allSettled(bgPromises);
  assertTrue(deliveredProblems.length >= 1, "non-preview render error reported via onProblem");
  assertEq(deliveredProblems.at(-1)?.docAddress, "/ada/new-slug", "render problem carries docAddress");
  assertEq(deliveredProblems.at(-1)?.grant, "g-ext", "render problem carries writer grant");

  // Unparseable render error ("Erga's viewer:") does not deliver
  const beforeIgnore = deliveredProblems.length;
  renderErrs = ["Erga's viewer: ignore me"];
  renderPage = "index.html";
  await handleFast(
    host.handle(
      new Request("https://example.com/api/operations/eval_in_page", {
        method: "POST",
        headers: { ...adaHdrs, "content-type": "application/json" },
        body: JSON.stringify({ path: "index.html", expression: "1" }),
      })
    )
  );
  await Promise.allSettled(bgPromises);
  assertEq(deliveredProblems.length, beforeIgnore, "unparseable render error not delivered");

  // reportProblem via WebSocket: invalid ignored, valid delivered with docAddress
  const countBeforeProb = deliveredProblems.length;
  await Effect.runPromise(host.participants.message(wsShell, JSON.stringify({ type: "problem", kind: "bogus" })));
  await Promise.allSettled(bgPromises);
  assertEq(deliveredProblems.length, countBeforeProb, "invalid problem ignored");
  await Effect.runPromise(
    host.participants.message(
      wsShell,
      JSON.stringify({ type: "problem", kind: "script", path: "app.js", line: 3, message: "TypeError: x", page: "index.html" })
    )
  );
  await Promise.allSettled(bgPromises);
  assertTrue(deliveredProblems.length > countBeforeProb, "valid socket problem reported");
  assertEq(deliveredProblems.at(-1)?.docAddress, "/ada/new-slug", "socket problem carries docAddress");
  // A plain merge a tab reports goes to the directory as this document's (its id, nothing of its text).
  await Effect.runPromise(host.participants.message(wsShell, MERGE_FELL_BACK));
  await Promise.allSettled(bgPromises);
  const docId = (await s2.get<DocumentInfo>(KEYS.meta))?.id;
  assertEq(JSON.stringify(fellBack), JSON.stringify([docId]), "a plain merge is counted as the document's");

  // Join a 2nd tab with NO pending waits -> does not get uploads msg; leave all editor tabs -> triggers history.cutSoon("left")
  const sent2: unknown[] = [];
  const ws2: TabSocket = { send: (m) => sent2.push(m), close: () => {} };
  socks.set(ws2, { id: "t2", readOnly: false, epoch: admEdit.room.epoch, person: { id: "ada", name: "Ada" }, events: true });
  host.participants.join(ws2);
  await new Promise((r) => setTimeout(r, 0));
  assertTrue(!parseJsonMsgs(sent2).some((m) => m.type === "uploads"), "joined tab with no waits gets no uploads msg");
  host.participants.closed(wsShell);
  host.participants.closed(ws2);
  await new Promise((r) => setTimeout(r, 0));

  // Reopen with info.uncut = false & head >= 1 (does NOT cut), vs info.uncut = true (cuts!), vs head == 0 (cuts!)
  const vCountBase = (await Effect.runPromise(host.versionsState()))!.total;
  const rawInfo = (await s2.get<DocumentInfo>(KEYS.meta))!;
  await s2.put(KEYS.meta, { ...rawInfo, uncut: false });
  const hostCleanOpen = new DocumentHost(makeRichDeps(s2, b2));
  await Effect.runPromise(hostCleanOpen.admit(new Request("https://example.com/api/doc")));
  await new Promise((r) => setTimeout(r, 0));
  assertEq((await Effect.runPromise(hostCleanOpen.versionsState()))!.total, vCountBase, "clean onOpen with head>0 does not cut");

  await s2.put(KEYS.file + "index.html", enc("<h1>ChangedForUncut</h1>"));
  await s2.put(KEYS.meta, { ...rawInfo, uncut: true });
  const hostUncut = new DocumentHost(makeRichDeps(s2, b2));
  await Effect.runPromise(hostUncut.admit(new Request("https://example.com/api/doc")));
  await new Promise((r) => setTimeout(r, 0));
  assertTrue((await Effect.runPromise(hostUncut.versionsState()))!.total >= vCountBase, "uncut onOpen cuts");

  // head == 0 with uncut = false -> onOpen cuts version 1!
  const sZero = new MemoryStorage();
  await sZero.put(KEYS.meta, { id: "dz", owner: "ada", index: "index.html", created: 1, uncut: false });
  await sZero.put(KEYS.file + "index.html", enc("<h1>ZeroHead</h1>"));
  const hostZeroHead = new DocumentHost(makeRichDeps(sZero, new MemoryBlobs()));
  await Effect.runPromise(hostZeroHead.admit(new Request("https://example.com/api/doc")));
  await new Promise((r) => setTimeout(r, 0));
  assertTrue(((await Effect.runPromise(hostZeroHead.versionsState()))?.total ?? 0) >= 1, "head==0 onOpen cuts version 1");

  await Effect.runPromise(hostUncut.delete());
  assertEq(await hostUncut.roomText("index.html"), null, "after delete roomText null");
}
