// Protocol oracle for document/api/host.ts:
//   - Closed storedFile: HEAD empty body, GET 200/304/206 + X-Erga-Source: stored, blobPointer with blobs vs open fallback without,
//     trailing-slash & clean-path 302 (no-store), missing/invalid 404 (text/plain), unwritten bypass (both direct & sub/index.html),
//     disk doc bypass, and missing doc 404 / NoSuchDocument.
//   - Open-room lifecycle: isOpen/doc, first version cut (by, summary, no double-cut), view broadcast with digests & lastAuthor,
//     naming.set syncing room title (set/slug-only/clear), setTitle idempotent skip & failure, restore, joined pending uploads,
//     render empty-errors no-problem & docAddr attribution, runtime problem parsing, turn broadcast, and x-erga-grant forwarding.
// Imported by dev/oracles/room/host-uploads-laws.ts.

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { DOC_HEADERS, type Hello } from "../../../contracts/http/document.ts";
import { decodeStart } from "../../../contracts/room/socket.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import type { DocumentDeps, DocumentDirectory } from "../../../document/life/document.ts";
import type { Sockets, Tab, TabSocket } from "../../../document/room/participants.ts";
import { KEYS } from "../../../document/store/storage.ts";
import type { DeliveredProblem } from "../../../shared/problem-hold.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, pass, violation } from "../index.ts";

const enc = (s: string) => new TextEncoder().encode(s);

function makeDeps(
  storage: MemoryStorage,
  blobs: MemoryBlobs | undefined,
  opts: {
    renameFail?: boolean;
    diskStorage?: MemoryStorage;
    onProblem?: (p: DeliveredProblem) => void;
    render?: DocumentDeps["render"];
    bg?: Promise<unknown>[];
    onRename?: (patch: { title?: string | null; slug?: string | null }) => void;
    /** The directory's answer to its next `on` comes when `wait` ends: the row as it was read before. */
    late?: { on: "edited" | "get" | null; calls: number; wait: Promise<void> };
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
  const perms = [{ login: "ada", role: "owner" as const }];
  const read = async (on: "edited" | "get") => {
    const was = row;
    if (opts.late?.on == on) (opts.late.on = null), opts.late.calls++, await opts.late.wait;
    return was;
  };
  const directory: DocumentDirectory = {
    get: () => read("get"),
    rename: async (_id, patch) => {
      opts.onRename?.(patch);
      if (opts.renameFail) throw new Error("rename refused");
      row = {
        ...row,
        ...(patch.title !== undefined ? { title: patch.title || "Untitled", titleSet: Boolean(patch.title) } : {}),
        ...(patch.slug !== undefined && patch.slug ? { slug: patch.slug, slugSet: true } : {}),
      };
      return { doc: row };
    },
    add: async () => ({ doc: row }),
    edited: async () => ({ doc: await read("edited"), renamed: false }),
    setPages: async () => {},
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
    reanchor: () => {},
    blobs,
    directory,
    tabs: { count: () => 0, closeAll: () => {} },
    sandbox: async () => ({ ok: true }),
    ...(opts.render ? { render: opts.render } : {}),
    ...(opts.diskStorage ? { disk: { storage: () => opts.diskStorage! } } : {}),
    ...(opts.onProblem ? { onProblem: opts.onProblem } : {}),
    descriptionKey: async () => "",
    sites: { forget: async () => {} },
    timing: { idleMs: 60_000, maxMs: 300_000, writeDelay: 60_000, fileDelay: 60_000, holdMs: 0 },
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

type HostProtoScenario = "closedStoredAndFallbacks" | "lifecycleViewsTitleAndProblems";

defineOracle<{ scenario: HostProtoScenario }, { scenario: HostProtoScenario }, null>({
  id: "room.host-protocol",
  owns: ["document/api/host.ts", "document/life/document.ts"],
  law: {
    id: "room.host-protocol.law",
    statement:
      "DocumentHost serves closed stored files without waking the room (except on unwritten files, disk docs, or blobless refs), cuts the first version cleanly, broadcasts views/turns/uploads, syncs titles idempotently, keeps a rename's name when the rename comes while an edit or a tab's first ask of the directory waits for its answer, and attributes runtime and render problems with document addresses.",
    authority: "document/api/host.ts",
  },
  histories: {
    fixed: [
      { name: "closed-stored-and-fallbacks", history: { scenario: "closedStoredAndFallbacks" } },
      { name: "lifecycle-views-title-and-problems", history: { scenario: "lifecycleViewsTitleAndProblems" } },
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
        const passHdr = { [DOC_HEADERS.checked]: "files" };
        const ok = (cond: boolean, detail: string) => observe("check", { ok: cond, detail: cond ? "ok" : detail });

        if (plan.scenario == "closedStoredAndFallbacks") {
          const storage = new MemoryStorage();
          const blobs = new MemoryBlobs();
          const host = new DocumentHost(makeDeps(storage, blobs));
          await Effect.runPromise(
            host.create(
              "ada",
              "doc1",
              {
                "index.html": "<h1>V1</h1>",
                "sub/index.html": "<h1>Sub</h1>",
                "pic.png": new Uint8Array([9, 8, 7]),
              },
              "index.html",
              { expires: null }
            )
          );

          // 1. Closed storedFile: isOpen false, GET 200 (Server-Timing: stored), HEAD empty body, 304, 206, blobPointer (X-Erga-Blob + no-cache),
          //    /doc/sub (302 sub/index.html, no-store), /doc/sub/ (302 index.html), missing/bad 404 (text/plain; charset=utf-8).
          const closedBefore = !host.isOpen();
          const deniedView = await Effect.runPromise(host.view({ login: "stranger" }, { page: "" }));
          const rClosed = await Effect.runPromise(host.handle(new Request("https://example.com/doc/index.html", { headers: passHdr })));
          const etag = rClosed.headers.get("etag") ?? "";
          const rHead = await Effect.runPromise(
            host.handle(new Request("https://example.com/doc/index.html", { method: "HEAD", headers: passHdr }))
          );
          const r304 = await Effect.runPromise(
            host.handle(new Request("https://example.com/doc/index.html", { headers: { ...passHdr, "if-none-match": etag } }))
          );
          const r206 = await Effect.runPromise(
            host.handle(new Request("https://example.com/doc/index.html", { headers: { ...passHdr, range: "bytes=0-3" } }))
          );
          const rBlob = await Effect.runPromise(host.handle(new Request("https://example.com/doc/pic.png", { headers: passHdr })));
          const rSubNoSlash = await Effect.runPromise(host.handle(new Request("https://example.com/doc/sub", { headers: passHdr })));
          const rSubSlash = await Effect.runPromise(host.handle(new Request("https://example.com/doc/sub/", { headers: passHdr })));
          const rBad = await Effect.runPromise(host.handle(new Request("https://example.com/doc/.dot", { headers: passHdr })));
          const rMiss = await Effect.runPromise(host.handle(new Request("https://example.com/doc/nope/", { headers: passHdr })));
          const closedBasicOk =
            closedBefore &&
            !host.isOpen() &&
            deniedView?.role === null &&
            rClosed.status == 200 &&
            rClosed.headers.get("server-timing")?.includes('desc="stored ') === true &&
            rHead.status == 200 &&
            (await rHead.text()) == "" &&
            r304.status == 304 &&
            r206.status == 206 &&
            (await r206.text()) == "<h1>" &&
            rBlob.status == 200 &&
            rBlob.headers.get("x-erga-blob") != null &&
            rBlob.headers.get("cache-control") == "no-cache" &&
            rSubNoSlash.status == 302 &&
            rSubNoSlash.headers.get("location") == "sub/index.html" &&
            rSubNoSlash.headers.get("cache-control") == "no-store" &&
            rSubSlash.status == 302 &&
            rSubSlash.headers.get("location") == "index.html" &&
            rBad.status == 404 &&
            rBad.headers.get("content-type") == "text/plain; charset=utf-8" &&
            (await rBad.text()) == "Not found" &&
            rMiss.status == 404;

          // 2. Closed storedFile with unwritten sub/index.html MUST open room on /doc/sub/ instead of serving stale redirect/file!
          await storage.put(KEYS.unwritten, ["sub/index.html"]);
          const rSubUnwritten = await Effect.runPromise(host.handle(new Request("https://example.com/doc/sub/", { headers: passHdr })));
          const subUnwrittenOpened = rSubUnwritten.status == 302 && host.isOpen();
          const openView = await Effect.runPromise(host.view({ login: "ada" }, { page: "" }));
          const snap = await Effect.runPromise(host.snapshot());
          const openViewAndSnapOk =
            openView?.role == "owner" && typeof snap?.files["index.html"] == "string" && typeof snap?.files["pic.png"] == "object";

          // 3. Direct unwritten index.html opens a fresh closed host.
          const storage2 = new MemoryStorage();
          const host2 = new DocumentHost(makeDeps(storage2, new MemoryBlobs()));
          await Effect.runPromise(host2.create("ada", "doc1", { "index.html": "<h1>A</h1>" }, "index.html", { expires: null }));
          await storage2.put(KEYS.unwritten, ["index.html"]);
          const rIdxUnwritten = await Effect.runPromise(
            host2.handle(new Request("https://example.com/doc/index.html", { headers: passHdr }))
          );
          const idxUnwrittenOpened = rIdxUnwritten.status == 200 && host2.isOpen();

          // 4. Closed host WITHOUT blobs: missing index returns 404; blob ref with no deps.blobs opens the room!
          const noBlobStorage = new MemoryStorage();
          const noBlobHost = new DocumentHost(makeDeps(noBlobStorage, undefined));
          await Effect.runPromise(noBlobHost.create("ada", "doc1", { "index.html": "<p>a</p>" }, "index.html", { expires: null }));
          await noBlobStorage.delete(KEYS.file + "index.html");
          const missIdx = await Effect.runPromise(noBlobHost.handle(new Request("https://example.com/doc/", { headers: passHdr })));
          await noBlobStorage.put(KEYS.ref + "pic.png", { hash: "a".repeat(64), size: 3, at: 1 });
          const blobFallback = await Effect.runPromise(
            noBlobHost.handle(new Request("https://example.com/doc/pic.png", { headers: passHdr }))
          );
          const noBlobsOk = missIdx.status == 404 && noBlobHost.isOpen() && blobFallback.status == 404;

          // 5. Closed disk doc opens the room on /doc/* (does not bypass via storedFile); missing doc returns 404 & NoSuchDocument.
          const diskFiles = new MemoryStorage();
          await diskFiles.put(KEYS.file + "index.html", enc("<h1>Disk</h1>"));
          const diskHost = new DocumentHost(makeDeps(new MemoryStorage(), undefined, { diskStorage: diskFiles }));
          await Effect.runPromise(diskHost.link("ada", "doc1", "index.html", { path: "/tmp/d", slug: "d" }));
          const diskDocRes = await Effect.runPromise(
            diskHost.handle(new Request("https://example.com/doc/index.html", { headers: passHdr }))
          );
          const emptyHost = new DocumentHost(makeDeps(new MemoryStorage(), undefined));
          const missingHandle = await Effect.runPromise(
            emptyHost.handle(new Request("https://example.com/doc/index.html", { headers: passHdr }))
          );
          const missingWrite = await Effect.runPromiseExit(emptyHost.write({ "a.txt": "x" }, []));
          const missingTag = Exit.isFailure(missingWrite) ? String(missingWrite.cause) : "";
          const diskAndMissOk =
            diskDocRes.status == 200 && diskHost.isOpen() && missingHandle.status == 404 && missingTag.includes("NoSuchDocument");

          ok(
            closedBasicOk && subUnwrittenOpened && openViewAndSnapOk && idxUnwrittenOpened && noBlobsOk && diskAndMissOk,
            `closed host failed: basic=${closedBasicOk} subU=${subUnwrittenOpened} ovs=${openViewAndSnapOk} idxU=${idxUnwrittenOpened} nb=${noBlobsOk} dm=${diskAndMissOk}`
          );
        } else {
          // lifecycleViewsTitleAndProblems
          const storage = new MemoryStorage();
          const blobs = new MemoryBlobs();
          const { socks, sockets } = makeSockets();
          const problems: DeliveredProblem[] = [];
          const bg: Promise<unknown>[] = [];
          const renamePatches: { title?: string | null; slug?: string | null }[] = [];
          let renderErrors: string[] = [];
          const host = new DocumentHost(
            makeDeps(storage, blobs, {
              bg,
              onProblem: (p) => problems.push(p),
              onRename: (p) => renamePatches.push(p),
              render: async (job) => ({ errors: renderErrors, value: job.html, shots: [] }),
            }),
            sockets
          );
          await Effect.runPromise(host.create("ada", "doc1", { "index.html": "<h1>V1</h1>" }, "index.html", { expires: null }));

          // 1. Open cuts version 1 with authors=["ada"], description="First version"; reopening doesn't double-cut.
          const opened = (await Effect.runPromise(host.admit(new Request("https://example.com/api/doc", { headers: adaHdrs }))))!;
          const vState1 = await Effect.runPromise(host.versionsState());
          const v1 = vState1?.versions[0];
          const firstCutOk = vState1?.versions.length == 1 && v1?.authors.includes("ada") === true && v1?.description == "First version";

          // 2. Join shell tab after queuing a pending upload -> receives { type: "uploads" }.
          await Effect.runPromise(
            host.write(
              { "pending.bin": { hash: "d".repeat(64), size: 9, at: 1 } },
              [],
              { login: "ada" },
              { who: { login: "ada" }, name: "Ada", origin: "https://example.com" }
            )
          );
          const tabMsgs: Record<string, unknown>[] = [];
          const ws: TabSocket = { send: (m) => tabMsgs.push(typeof m == "string" ? JSON.parse(m) : m), close: () => {} };
          socks.set(ws, {
            id: "t-join",
            readOnly: false,
            epoch: opened.room.epoch,
            person: { id: "ada", name: "Ada" },
            events: true,
            shell: true,
          });
          host.participants.join(ws);
          for (let i = 0; i < 12; i++) await Promise.resolve();
          const joinedUploadsOk = tabMsgs.some((m) => m.type == "uploads");

          // 3. Edit triggers view broadcast ({ type: "view", ver, paths, digests, by }) WITHOUT emitting external file-edit!
          const extBeforeNonExt = tabMsgs.filter((m) => m.type == "file-edit").length;
          await Effect.runPromise(host.write({ "index.html": "<h1>V2</h1>" }, [], { login: "ada" }));
          for (let i = 0; i < 6 && !tabMsgs.some((m) => m.type == "view"); i++) await new Promise<void>((r) => setImmediate(r));
          const noFileEditOnNormalWrite = tabMsgs.filter((m) => m.type == "file-edit").length == extBeforeNonExt;
          const viewMsg = tabMsgs.find((m) => m.type == "view") as
            | { ver?: string; paths?: string[]; digests?: unknown; by?: string }
            | undefined;
          await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/operations/write", {
                method: "POST",
                headers: {
                  ...adaHdrs,
                  [DOC_HEADERS.via]: JSON.stringify("their agent"),
                  [DOC_HEADERS.turn]: "t1",
                  [DOC_HEADERS.grant]: "g-turn",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ path: "index.html", content: "<h1>V3</h1>" }),
              })
            )
          );
          await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/turn-done", {
                method: "POST",
                headers: { ...adaHdrs, [DOC_HEADERS.via]: JSON.stringify("their agent"), [DOC_HEADERS.turn]: "t1" },
              })
            )
          );
          const undoTurnState = (await (
            await Effect.runPromise(host.handle(new Request("https://example.com/api/undo", { headers: adaHdrs })))
          ).json()) as { turn: { version: string } | null };
          const viewAndTurnOk =
            noFileEditOnNormalWrite &&
            Boolean(viewMsg?.ver) &&
            viewMsg?.by == "ada" &&
            viewMsg?.digests != null &&
            Boolean(undoTurnState.turn?.version);

          // 4. Restore version 1 brings back "<h1>V1</h1>"; naming.set & setTitle sync room title & skip idempotent renames!
          const restored = await Effect.runPromise(host.restore(1, { login: "ada" }, "index.html"));
          const restoredText = (await host.roomText("index.html"))?.toString() ?? "";
          renamePatches.length = 0;
          // Direct calls.rename exercises naming.set -> room.setTitle sync (set, slug-only preserve, empty clear)!
          await Effect.runPromise(host.call((c) => c.rename({ id: "ada", name: "Ada" }, { title: "Via Rename" })));
          const titleAfterRenameSet = opened.room.title;
          await Effect.runPromise(host.call((c) => c.rename({ id: "ada", name: "Ada" }, { slug: "custom-slug" })));
          const titleAfterSlugOnly = opened.room.title;
          await Effect.runPromise(host.call((c) => c.rename({ id: "ada", name: "Ada" }, { title: "" })));
          const titleAfterRenameClear = opened.room.title;
          const setT1 = await opened.setTitle("Custom Title");
          const setT1Again = await opened.setTitle("Custom Title"); // Idempotent skip!
          const startAfterSet = decodeStart<Hello>(
            new Uint8Array(
              await (await Effect.runPromise(host.handle(new Request("https://example.com/api/start", { headers: adaHdrs })))).arrayBuffer()
            )
          ).hello;
          const clearT = await opened.setTitle("");
          const clearTAgain = await opened.setTitle(""); // Already unset -> idempotent skip!
          const titleAfterClear = opened.room.title;
          const titleOk =
            restored.ok === true &&
            restoredText == "<h1>V1</h1>" &&
            titleAfterRenameSet == "Via Rename" &&
            titleAfterSlugOnly == "Via Rename" &&
            titleAfterRenameClear == "" &&
            setT1 === true &&
            setT1Again === true &&
            clearT === true &&
            clearTAgain === true &&
            renamePatches.length == 5 &&
            startAfterSet.info.docName?.title == "Custom Title" &&
            titleAfterClear == "";

          // 5. External write triggers file-edit + runtime problem attribution with docAddr; malformed problem ignored; empty render errors don't report.
          const countBeforeExt = tabMsgs.filter((m) => m.type == "file-edit").length;
          await Effect.runPromise(
            host.write({ "index.html": "<h1>V1-ext</h1>" }, [], { login: "ada", via: "a shared agent (Bridge)", grant: "g1" })
          );
          const gotExtFileEdit = tabMsgs.filter((m) => m.type == "file-edit" && m.external === true).length > countBeforeExt;
          // Render with 0 errors must NOT report a problem!
          renderErrors = [];
          await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/operations/eval_in_page", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ path: "index.html", expression: "1" }),
              })
            )
          );
          await Promise.all(bg.splice(0));
          const zeroAfterCleanRender = problems.length == 0;
          // Malformed runtime problem message is ignored; valid one reports with docAddr (/ada/custom-slug).
          await Effect.runPromise(host.participants.message(ws, JSON.stringify({ type: "problem", bad: true })));
          await Effect.runPromise(
            host.participants.message(
              ws,
              JSON.stringify({
                type: "problem",
                kind: "script",
                path: "index.html",
                line: 3,
                message: "ReferenceError: x",
                page: "index.html",
              })
            )
          );
          await Promise.all(bg.splice(0));
          for (let i = 0; i < 4 && problems.length == 0; i++) await new Promise<void>((r) => setImmediate(r));
          const runtimeProbAddr = problems[0]?.docAddress;
          // Non-preview render WITH error reports a second problem with docAddr.
          renderErrors = ["TypeError: boom (https://example.com/doc/index.html:2)"];
          await Effect.runPromise(
            host.handle(
              new Request("https://example.com/api/operations/eval_in_page", {
                method: "POST",
                headers: { ...adaHdrs, "content-type": "application/json" },
                body: JSON.stringify({ path: "index.html", expression: "1" }),
              })
            )
          );
          await Promise.all(bg.splice(0));
          for (let i = 0; i < 4 && problems.length < 2; i++) await new Promise<void>((r) => setImmediate(r));
          const problemsOk =
            gotExtFileEdit &&
            zeroAfterCleanRender &&
            problems.length >= 2 &&
            runtimeProbAddr == "/ada/custom-slug" &&
            problems[1]?.docAddress == "/ada/custom-slug";

          // 6. Failing rename host returns false on setTitle and { ok: false } on rename.
          const failRenameHost = new DocumentHost(makeDeps(new MemoryStorage(), undefined, { renameFail: true }));
          await Effect.runPromise(failRenameHost.create("ada", "doc1", { "index.html": "<p>x</p>" }, "index.html", { expires: null }));
          const openedFail = (await Effect.runPromise(
            failRenameHost.admit(new Request("https://example.com/api/doc", { headers: adaHdrs }))
          ))!;
          const setTitleFailed = (await openedFail.setTitle("Nope")) === false;
          const renameFailed =
            (await Effect.runPromise(failRenameHost.call((c) => c.rename({ id: "ada", name: "Ada" }, { title: "X" }))))?.ok === false;

          // 7. The name that the document keeps is the directory's last answer. An ask of the directory is under way
          // (the row was read, the answer is late) when a person renames the document: an edit's ask, or a tab's first
          // one of a document with no name kept yet. The old row's name is not kept over the rename's. (Kept, the
          // next tab to open was told the old title.)
          const start = (h: DocumentHost) =>
            Effect.runPromise(h.handle(new Request("https://example.com/api/start", { headers: adaHdrs })));
          const keptAfter = async (on: "edited" | "get") => {
            let answer = () => {};
            const late = { on: null as "edited" | "get" | null, calls: 0, wait: new Promise<void>((r) => (answer = r)) };
            const h = new DocumentHost(makeDeps(new MemoryStorage(), undefined, { late }));
            await Effect.runPromise(h.create("ada", "doc1", { "index.html": "<p>x</p>" }, "index.html", { expires: null }));
            await Effect.runPromise(h.admit(new Request("https://example.com/api/doc", { headers: adaHdrs })));
            late.on = on;
            const asking = on == "get" ? start(h) : Effect.runPromise(h.write({ "index.html": "<h1>Edited</h1>" }, [], { login: "ada" }));
            const turns = async (done: () => boolean) => {
              for (let i = 0; i < 8 && !done(); i++) await new Promise<void>((r) => setImmediate(r));
            };
            await turns(() => late.calls > 0);
            const renaming = Effect.runPromise(h.call((c) => c.rename({ id: "ada", name: "Ada" }, { title: "Later" })));
            await turns(() => false);
            answer();
            await Promise.all([asking, renaming]);
            await turns(() => false);
            const kept = decodeStart<Hello>(new Uint8Array(await (await start(h)).arrayBuffer())).hello.info.docName?.title;
            return `${late.calls} ${kept}`;
          };
          const kept = [await keptAfter("edited"), await keptAfter("get")].join(", ");
          const lastAnswerKept = kept == "1 Later, 1 Later";

          ok(
            firstCutOk && joinedUploadsOk && viewAndTurnOk && titleOk && problemsOk && setTitleFailed && renameFailed && lastAnswerKept,
            `host lifecycle failed: cut=${firstCutOk} up=${joinedUploadsOk} vt=${viewAndTurnOk} tit=${titleOk} prob=${problemsOk} sf=${setTitleFailed} rf=${renameFailed} last=${lastAnswerKept} (${kept})`
          );
        }
      },
    },
  ],
  check: (_plan, trace) => {
    const c = trace.find((o) => o.checkpoint == "check")?.value as { ok: boolean; detail: string } | undefined;
    if (!c) return violation("room.host-protocol.law", "check", "missing check observation");
    return c.ok ? pass : violation("room.host-protocol.law", "check", c.detail, { actual: c, expected: { ok: true } });
  },
  calibrations: [
    {
      name: "catches-stale-unwritten-served-while-closed",
      law: "room.host-protocol.law",
      history: "closed-stored-and-fallbacks",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "check" ? { ...o, value: { ok: false, detail: "stale stored served" } } : o)),
    },
  ],
  determinism: true,
});
