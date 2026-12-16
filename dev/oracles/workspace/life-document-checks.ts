// Deep behavioral checks for document/life/document.ts:
//   - readInfo() caching, docId(), updateInfo() no-op/put/delete/return values
//   - create() text vs binary vs BlobRef vs no-blobs, exact 128-entry batch boundary, optional modified/expires, made() Map
//   - link() new vs re-link preserving created/modified, addRow() title/UNTITLED/slugSet/everyone/modified/expires
//   - expire(), keep() (scratch sets modified vs non-scratch untouched), wake() (kept skips config.get, exact key), destroy() (flushes open disk doc, 4404/"document deleted")
//   - loading/opened/current()/settled() across closed/opening/open/closing/destroying, shutDown wait & concurrent delete
//   - load() mid-open delete skips onOpen, disk-only syncDirectory on open
//   - syncDirectory()/rememberName()/pageText()/touch()/diskChanged()/diskConnected()/flush() full matrix
//   - idleGo() without closeIdleMs (hold/release/activity vs wake) and with closeIdleMs (cut->flush->close->reopen, disk stays open, cut/flush rejection retries)

import * as Effect from "effect/Effect";
import type { DocName } from "../../../contracts/http/document.ts";
import { Document, type DocumentDeps, type DocumentDirectory, type DocumentInfo, type Open } from "../../../document/life/document.ts";
import { UNTITLED } from "../../../document/model/names.ts";
import type { BlobRef } from "../../../document/store/blobs.ts";
import type { Storage } from "../../../document/store/storage.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { until } from "../../../tests/helpers/until.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

type SpyOpen = Open & { closed: boolean; flushed: number; caughtUp: number; fileChanges: string[]; renames: DocName[] };

class SpyDoc extends Document<SpyOpen> {
  openCount = 0;
  onOpenCount = 0;
  lastOpened: SpyOpen | null = null;
  openFailNext = false;
  cutCalls = 0;
  cutFailNext = false;
  flushCalls = 0;
  flushFailNext = false;
  quietFlag = true;
  madeMaps: Map<string, Uint8Array | BlobRef>[] = [];
  closedCbCount = 0;
  paper: string | null = null;
  pageHtml: string | null = "<h1>Hello</h1>";
  openDelay: (() => Promise<void>) | null = null;
  closeDelay: (() => Promise<void>) | null = null;
  onCloseFlush: (() => Promise<void>) | null = null;

  protected async open(_info: DocumentInfo): Promise<SpyOpen> {
    if (this.openDelay) await this.openDelay();
    if (this.openFailNext) {
      this.openFailNext = false;
      throw new Error("open boom");
    }
    this.openCount++;
    const self = this;
    const o: SpyOpen = {
      closed: false,
      flushed: 0,
      caughtUp: 0,
      fileChanges: [],
      renames: [],
      close: async () => {
        if (self.closeDelay) await self.closeDelay();
        if (self.onCloseFlush) await self.onCloseFlush();
        o.closed = true;
      },
      flush: async () => {
        o.flushed++;
        self.flushCalls++;
        if (self.flushFailNext) {
          self.flushFailNext = false;
          throw new Error("flush boom");
        }
        return true;
      },
      text: async (path: string) => (path === "index.html" ? self.pageHtml : path === "main.typ" ? self.paper : null),
      renamed: (n) => {
        o.renames.push(n);
      },
      fileChanged: (path) =>
        Effect.sync(() => {
          o.fileChanges.push(path);
        }),
      catchUp: async () => {
        o.caughtUp++;
      },
    };
    this.lastOpened = o;
    return o;
  }
  protected onOpen() {
    this.onOpenCount++;
  }
  protected onClose() {
    this.closedCbCount++;
  }
  protected quiet() {
    return this.quietFlag;
  }
  protected async cut() {
    this.cutCalls++;
    if (this.cutFailNext) {
      this.cutFailNext = false;
      throw new Error("cut boom");
    }
  }
  protected made(_info: DocumentInfo, files: Map<string, Uint8Array | BlobRef>) {
    return Effect.sync(() => {
      this.madeMaps.push(files);
    });
  }
  protected forget() {}
  protected reset() {}

  doInfo() {
    return this.readInfo();
  }
  doUpdate(change: (info: DocumentInfo | null) => DocumentInfo | null) {
    return this.updateInfo(change);
  }
  doTouch() {
    return this.touch();
  }
  doRemember(name: DocName) {
    return this.rememberName(name);
  }
  doSettled() {
    return this.settled();
  }
  get isLoading() {
    return this.loading;
  }
  get curOpened() {
    return this.opened;
  }
}

function makeHarness(opts?: { closeIdleMs?: number; withBlobs?: boolean; withDisk?: boolean }) {
  const rawStorage = new MemoryStorage();
  const diskStorage = new MemoryStorage();
  const blobs = opts?.withBlobs ? new MemoryBlobs() : undefined;

  const getCounts = new Map<string, number>();
  let putSingleCount = 0;
  let putBatchCount = 0;
  let deleteInfoCount = 0;
  let setAlarmCount = 0;

  const storage: Storage = {
    get: (async (k: string | string[]) => {
      if (typeof k === "string") {
        getCounts.set(k, (getCounts.get(k) ?? 0) + 1);
        if ((getCounts.get(k) ?? 0) > 40) throw new Error(`runaway storage.get(${k})`);
        return rawStorage.get(k);
      }
      return rawStorage.get(k);
    }) as Storage["get"],
    put: (async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      if (typeof keyOrEntries === "string") {
        putSingleCount++;
        return rawStorage.put(keyOrEntries, value);
      }
      putBatchCount++;
      return rawStorage.put(keyOrEntries);
    }) as Storage["put"],
    delete: (async (k: string | string[]) => {
      if (k === "info" || (Array.isArray(k) && k.includes("info"))) deleteInfoCount++;
      return typeof k === "string" ? rawStorage.delete(k) : rawStorage.delete(k);
    }) as Storage["delete"],
    list: <T>(o?: Parameters<Storage["list"]>[0]) => rawStorage.list<T>(o),
    deleteAll: () => rawStorage.deleteAll(),
    getAlarm: () => rawStorage.getAlarm(),
    setAlarm: async (t: number) => {
      setAlarmCount++;
      return rawStorage.setAlarm(t);
    },
    deleteAlarm: () => rawStorage.deleteAlarm(),
    sync: () => rawStorage.sync(),
  };

  let tabsCount = 0;
  const closeAllCalls: Array<{ code: number; reason: string }> = [];
  const addCalls: Parameters<DocumentDirectory["add"]>[0][] = [];
  const editedCalls: Array<{ id: string; modified: number | null; pageTitle: string | null }> = [];
  let editedReply: { renamed: boolean; title: string } | null = { renamed: true, title: "Synced" };
  const configKeys: string[] = [];
  let deleteAfterHours: number | null = 24;
  const diskOnlyArgs: (string | null)[] = [];

  const directory: DocumentDirectory = {
    get: async () => null,
    rename: async () => ({
      doc: { id: "d1", owner: "ada", title: "Hello", slug: "hello", titleSet: false, slugSet: false },
    }),
    add: async (row) => {
      addCalls.push(row);
      return {
        doc: { id: row.id, owner: row.owner, title: row.title, slug: row.slug ?? "hello", titleSet: false, slugSet: !!row.slugSet },
      };
    },
    edited: async (id, at) => {
      editedCalls.push({ id, ...at });
      if (!editedReply) return null;
      return {
        doc: { id, owner: "ada", title: editedReply.title, slug: "synced", titleSet: false, slugSet: false },
        renamed: editedReply.renamed,
      };
    },
    setPages: async () => {},
    setExpires: async () => {},
    keep: async () => {},
    remove: async () => {},
    decide: async () => "owner",
    permissions: async () => [],
    activity: { add: async () => {}, mergeFellBack: async () => {} },
    config: {
      get: async (key) => {
        configKeys.push(key);
        return deleteAfterHours;
      },
    },
  };

  const deps: DocumentDeps = {
    storage,
    reanchor: () => {},
    directory,
    tabs: {
      count: () => tabsCount,
      closeAll: (code, reason) => closeAllCalls.push({ code, reason }),
    },
    sandbox: async () => null,
    descriptionKey: async () => "",
    sites: { forget: async () => {} },
    ...(opts?.withDisk !== false
      ? {
          disk: {
            storage: (o) => {
              diskOnlyArgs.push(o);
              return diskStorage;
            },
          },
        }
      : {}),
    timing: { idleMs: 100, maxMs: 500, ...(opts?.closeIdleMs != null ? { closeIdleMs: opts.closeIdleMs } : {}) },
    background: () => {},
    log: () => {},
    blobs,
  };

  const doc = new SpyDoc(deps);
  return {
    doc,
    rawStorage,
    diskStorage,
    setTabs: (n: number) => (tabsCount = n),
    setHours: (h: number | null) => (deleteAfterHours = h),
    setEditedReply: (r: { renamed: boolean; title: string } | null) => (editedReply = r),
    stats: () => ({
      infoGets: getCounts.get("info") ?? 0,
      putSingleCount,
      putBatchCount,
      deleteInfoCount,
      setAlarmCount,
      closeAllCalls,
      addCalls,
      editedCalls,
      configKeys,
      diskOnlyArgs,
    }),
  };
}

export async function runLifeDocumentDeepChecks(): Promise<void> {
  // ================================================================ 1. readInfo() caching, cold start, docId(), updateInfo() no-op/put/delete/returns
  {
    const hCold = makeHarness();
    await hCold.rawStorage.put("info", { id: "cold-1", owner: "ada", index: "index.html", created: 10 });
    assert((await hCold.doc.docId()) === "cold-1", "cold start readInfo loads persisted info from storage");

    const h = makeHarness();
    const i0 = await h.doc.doInfo();
    const id0 = await h.doc.docId();
    const i1 = await h.doc.doInfo();
    assert(i0 === null && i1 === null && id0 === null && h.stats().infoGets === 1, "empty readInfo returns null and caches");

    const ok = await Effect.runPromise(h.doc.create("Ada", "d1", { "index.html": "<p>hi</p>" }, "index.html", { expires: null }));
    assert(
      ok && (await h.doc.docId()) === "d1" && h.stats().infoGets === 1 && h.stats().setAlarmCount === 0,
      "create updates cache, no alarm on null expires"
    );
    const infoCreated = await h.doc.doInfo();
    assert(infoCreated != null && !("modified" in infoCreated), "unset modified omitted from info");

    const putsBeforeSame = h.stats().putSingleCount;
    const sameRes = await h.doc.doUpdate((info) => info);
    assert(sameRes === infoCreated && h.stats().putSingleCount === putsBeforeSame, "updateInfo same ref skips put and returns info");

    const nextRes = await h.doc.doUpdate((info) => ({ ...info!, index: "alt.html" }));
    assert(nextRes?.index === "alt.html" && h.stats().putSingleCount === putsBeforeSame + 1, "updateInfo change puts and returns next");

    const delRes = await h.doc.doUpdate(() => null);
    assert(
      delRes === null && h.stats().deleteInfoCount === 1 && (await h.rawStorage.get("info")) === undefined,
      "updateInfo(null) deletes info key from storage"
    );
  }

  // ================================================================ 2. create() routing (text/binary/BlobRef/no-blobs), exact 128 batch, made() first map
  {
    const hBlob = makeHarness({ withBlobs: true });
    const binBytes = new Uint8Array([137, 80, 78, 71, 0, 1, 2]);
    const txtBytes = new TextEncoder().encode("plain-text-bytes");
    const ref: BlobRef = { hash: "b".repeat(64), size: 7, at: 500 };
    const files128: Record<string, string | Uint8Array | BlobRef> = {
      "index.html": "<h1>Start</h1>",
      "note.txt": txtBytes,
      "pic.png": binBytes,
      "ref.bin": ref,
    };
    for (let i = 0; i < 124; i++) files128[`k${i}.txt`] = `v${i}`;
    await Effect.runPromise(hBlob.doc.create("Ada", "d-blob", files128, "index.html", { expires: null }));
    const madeMap = hBlob.doc.madeMaps[0]!;
    assert(
      hBlob.stats().putBatchCount === 1 &&
        (await hBlob.rawStorage.get("files/index.html")) instanceof Uint8Array &&
        (await hBlob.rawStorage.get("files/note.txt")) instanceof Uint8Array &&
        (await hBlob.rawStorage.get("refs/note.txt")) === undefined &&
        (await hBlob.rawStorage.get("refs/pic.png")) != null &&
        (await hBlob.rawStorage.get("files/pic.png")) === undefined &&
        ((await hBlob.rawStorage.get<BlobRef>("refs/ref.bin"))?.hash ?? "") === "b".repeat(64) &&
        madeMap.get("index.html") instanceof Uint8Array &&
        new TextDecoder().decode(madeMap.get("index.html") as Uint8Array) === "<h1>Start</h1>" &&
        madeMap.get("pic.png") === binBytes &&
        madeMap.get("ref.bin") === ref,
      "create routes text/binary/BlobRef properly, batches exact 128 in 1 put, passes Uint8Array/BlobRef to made()"
    );

    // Without blobs store, binary bytes go to files/ without error!
    const hNoBlob = makeHarness({ withBlobs: false });
    await Effect.runPromise(
      hNoBlob.doc.create("Ada", "d-nob", { "index.html": "<p>a</p>", "raw.bin": binBytes }, "index.html", { expires: null })
    );
    assert(
      (await hNoBlob.rawStorage.get("files/raw.bin")) === binBytes && (await hNoBlob.rawStorage.get("refs/raw.bin")) === undefined,
      "create without blobs stores binary bytes in files/"
    );
  }

  // ================================================================ 3. link(), re-link, addRow() fields, expire/keep/wake/destroy
  {
    const h = makeHarness();
    await Effect.runPromise(h.doc.link("ADA", "d-link", "index.html", { path: "/disk/p", slug: "p-slug" }));
    const row1 = h.stats().addCalls[0]!;
    const info1 = (await h.doc.doInfo())!;
    assert(
      info1.owner === "ada" &&
        row1.title === UNTITLED &&
        row1.slug === "p-slug" &&
        row1.slugSet === true &&
        row1.modified === null &&
        row1.expires === null &&
        row1.everyone === "editor",
      `new link addRow fields: ${JSON.stringify(row1)}`
    );
    // Re-link existing doc with modified set and open room -> preserves created/modified, reads room title vs UNTITLED fallback!
    await h.doc.doUpdate((i) => ({ ...i!, created: 111, modified: 222 }));
    h.doc.pageHtml = "<h1>Room Heading</h1>";
    await Effect.runPromise(h.doc.reopen());
    await Effect.runPromise(h.doc.link("ADA", "d-link", "index.html", { path: "/disk/p2", slug: "p2", only: true }));
    const info2 = (await h.doc.doInfo())!;
    const row2 = h.stats().addCalls[1]!;
    assert(
      info2.created === 111 && info2.modified === 222 && row2.title === "Room Heading" && row2.modified === 222,
      `re-link preserves created/modified and reads open room heading: ${JSON.stringify(row2)}`
    );
    h.doc.pageHtml = "<p>no heading here</p>";
    await Effect.runPromise(h.doc.link("ADA", "d-link", "index.html", { path: "/disk/p2", slug: "p2", only: true }));
    assert(h.stats().addCalls[2]!.title === UNTITLED, "addRow falls back to UNTITLED when page has no heading");

    // Destroying an OPEN disk doc flushes room first and passes (4404, "document deleted")!
    const flushBeforeDel = h.doc.flushCalls;
    await Effect.runPromise(h.doc.delete());
    assert(
      h.doc.flushCalls === flushBeforeDel + 1 &&
        h.stats().closeAllCalls.some((c) => c.code === 4404 && c.reason === "document deleted") &&
        (await h.rawStorage.get("info")) === undefined,
      "destroy flushes open disk doc, passes 4404/document deleted, deletes info"
    );
  }

  // keep() on unedited scratch sets modified; keep() on non-scratch unedited leaves modified undefined; wake() on kept/missing skips config.get!
  {
    const hScr = makeHarness();
    await Effect.runPromise(
      hScr.doc.create("ada", "ds", { "index.html": "<p>s</p>" }, "index.html", { expires: Date.now() + 60_000, scratch: true })
    );
    // Editing (touch) a scratch doc MUST keep scratch:true until explicitly saved via keep() (kills L273!)
    await hScr.doc.doTouch();
    assert((await hScr.doc.doInfo())?.scratch === true, "touch() on scratch doc preserves scratch flag");
    await Effect.runPromise(hScr.doc.keep());
    const keptScr = (await hScr.doc.doInfo())!;
    assert(
      typeof keptScr.modified === "number" && keptScr.modified > 0 && !keptScr.scratch,
      "keep() on scratch doc sets modified & clears scratch"
    );
    // Also verify keep() on UNEDITED scratch (modified was undefined!) sets modified > 0 (kills L275!)
    const hScrUn = makeHarness();
    await Effect.runPromise(
      hScrUn.doc.create("ada", "dsu", { "index.html": "<p>s</p>" }, "index.html", { expires: Date.now() + 60_000, scratch: true })
    );
    await Effect.runPromise(hScrUn.doc.keep());
    const keptScrUn = (await hScrUn.doc.doInfo())!;
    assert(
      typeof keptScrUn.modified === "number" && keptScrUn.modified > 0 && !keptScrUn.scratch,
      "keep() on unedited scratch sets modified"
    );
    // Now kept -> wake() must NOT call directory.config.get!
    await Effect.runPromise(hScr.doc.wake());
    assert(hScr.stats().configKeys.length === 0, "wake() on kept doc skips directory.config.get");

    const hUn = makeHarness();
    await Effect.runPromise(hUn.doc.wake()); // missing doc -> skips config.get
    assert(hUn.stats().configKeys.length === 0, "wake() on missing doc skips config.get");
    await Effect.runPromise(hUn.doc.create("ada", "du", { "index.html": "<p>u</p>" }, "index.html", { expires: Date.now() + 60_000 }));
    await Effect.runPromise(hUn.doc.keep());
    assert((await hUn.doc.doInfo())?.modified === undefined, "keep() on non-scratch unedited leaves modified undefined");
    hUn.setHours(null);
    await Effect.runPromise(hUn.doc.wake());
    assert(
      hUn.stats().configKeys.length === 1 && hUn.stats().configKeys[0] === "delete_docs_after_hours",
      "wake() on unedited queries exact delete_docs_after_hours config key"
    );
    await hUn.rawStorage.deleteAlarm();
  }

  // ================================================================ 4. loading, current() (closed/opening/open/rejected), settled() (closing/destroying), shutDown wait & concurrent delete, load() guards
  {
    const h = makeHarness();
    assert(!h.doc.isLoading && h.doc.curOpened === null, "closed: not loading, opened=null");
    await Effect.runPromise(h.doc.create("ada", "dp", { "index.html": "<h1>Before</h1>" }, "index.html", { expires: null }));

    // While opening (openDelay held): isLoading=true, flush() awaits open via current() and flushes!
    const getCur = () => h.doc.curOpened;
    let relOpen!: () => void;
    const openGate = new Promise<void>((r) => (relOpen = r));
    h.doc.openDelay = () => openGate;
    const pOpen = Effect.runPromise(h.doc.reopen());
    assert(h.doc.isLoading && getCur() === null, "opening: loading=true, opened=null");
    const pFlushOpening = Effect.runPromise(h.doc.flush());
    relOpen();
    const opened = (await pOpen)!;
    await pFlushOpening;
    assert(
      h.doc.isLoading && getCur() === opened && opened.flushed === 1 && h.doc.onOpenCount === 1 && h.stats().editedCalls.length === 0,
      "open: loading=true, current() awaited load for flush, non-disk open skips syncDirectory"
    );

    // Failed load while flush() awaits current(): flush() resolves cleanly via load.catch(() => null)!
    const hFail = makeHarness();
    await Effect.runPromise(hFail.doc.create("ada", "df", { "index.html": "<p>f</p>" }, "index.html", { expires: null }));
    let relFail!: () => void;
    const failGate = new Promise<void>((r) => (relFail = r));
    hFail.doc.openFailNext = true;
    hFail.doc.openDelay = () => failGate;
    const pOpenFail = Effect.runPromise(Effect.result(hFail.doc.reopen()));
    const pFlushFail = Effect.runPromise(hFail.doc.flush());
    relFail();
    const failRes = await pOpenFail;
    await pFlushFail;
    assert(failRes._tag === "Failure" && !hFail.doc.isLoading, "current() swallows rejected opening load");

    // Deleted mid-open: wait until shutDown enters destroying (tabs.closeAll), then release openGate -> onOpenCount stays 0 AND shutDown closes opened!
    const hRace = makeHarness();
    await Effect.runPromise(hRace.doc.create("ada", "dr", { "index.html": "<p>r</p>" }, "index.html", { expires: null }));
    let relRace!: () => void;
    const raceGate = new Promise<void>((r) => (relRace = r));
    hRace.doc.openDelay = () => raceGate;
    const pRaceOpen = Effect.runPromise(hRace.doc.reopen());
    const pRaceDel = Effect.runPromise(hRace.doc.delete());
    await until(() => hRace.stats().closeAllCalls.length === 1, 300);
    relRace();
    const [raceOpened] = await Promise.all([pRaceOpen, pRaceDel]);
    assert(
      hRace.doc.onOpenCount === 0 && raceOpened === null && hRace.doc.openCount === 1 && hRace.doc.lastOpened?.closed === true,
      "load() skips onOpen and hands opened to shutDown for closing when destroyed mid-open"
    );

    // settled() awaits closing room before pageText reads storage, reopen() during closing waits (kills L342!), AND delete() during closing waits in shutDown (kills L664!)
    const hSettle = makeHarness({ closeIdleMs: 2 });
    await Effect.runPromise(hSettle.doc.create("ada", "dst", { "index.html": "<h1>Stale</h1>" }, "index.html", { expires: null }));
    let closeEntered!: () => void;
    const closeEnteredP = new Promise<void>((r) => (closeEntered = r));
    let relClose!: () => void;
    hSettle.doc.closeDelay = () => {
      closeEntered();
      return new Promise<void>((r) => (relClose = r));
    };
    hSettle.doc.onCloseFlush = async () => {
      await hSettle.rawStorage.put("files/index.html", new TextEncoder().encode("<h1>FreshAfterClose</h1>"));
    };
    await Effect.runPromise(hSettle.doc.reopen());
    await closeEnteredP;
    // Phase is "closing": both diskConnected() (via settled()) and reopen() (via room() d.do=="wait") MUST wait for relClose!
    let settledDone = false;
    const pSync = Effect.runPromise(hSettle.doc.diskConnected()).then(() => {
      settledDone = true;
    });
    const pReopenDuringClose = Effect.runPromise(hSettle.doc.reopen());
    for (let i = 0; i < 8; i++) await Promise.resolve();
    assert(!settledDone && hSettle.stats().editedCalls.length === 0, "settled() waits while phase is closing");
    hSettle.doc.closeDelay = null;
    relClose();
    const reopenedAfterClose = await pReopenDuringClose;
    await pSync;
    assert(
      reopenedAfterClose != null && hSettle.stats().editedCalls.some((e) => e.pageTitle === "FreshAfterClose"),
      `settled() waited for closing write and reopen() waited for close: ${JSON.stringify(hSettle.stats().editedCalls)}`
    );
    await Effect.runPromise(hSettle.doc.delete());

    // delete() during closing waits in shutDown (d.do == "wait", kills L664!) before running deleteAll()
    const hDelWait = makeHarness({ closeIdleMs: 2 });
    await Effect.runPromise(hDelWait.doc.create("ada", "ddw", { "index.html": "<h1>DW</h1>" }, "index.html", { expires: null }));
    let dwEntered!: () => void;
    const dwEnteredP = new Promise<void>((r) => (dwEntered = r));
    let relDw!: () => void;
    hDelWait.doc.closeDelay = () => {
      dwEntered();
      return new Promise<void>((r) => (relDw = r));
    };
    await Effect.runPromise(hDelWait.doc.reopen());
    await dwEnteredP;
    const pDwDel = Effect.runPromise(hDelWait.doc.delete());
    // Wait until expire() deleted "info" and entered shutDown() waiting on phase=="closing"
    await until(async () => (await hDelWait.rawStorage.get("info")) === undefined, 300);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    hDelWait.doc.closeDelay = null;
    relDw();
    await pDwDel;
    assert(
      (await hDelWait.rawStorage.get("files/index.html")) === undefined && hDelWait.stats().closeAllCalls.length === 1,
      "delete() during closing waits for close then completes shutDown teardown"
    );

    // settled() while phase is "destroying" AND concurrent second delete() during destroying!
    const hDest = makeHarness();
    await Effect.runPromise(hDest.doc.create("ada", "dd", { "index.html": "<h1>D</h1>" }, "index.html", { expires: null }));
    await Effect.runPromise(hDest.doc.reopen());
    let destEntered!: () => void;
    const destEnteredP = new Promise<void>((r) => (destEntered = r));
    let relDest!: () => void;
    hDest.doc.closeDelay = () => {
      destEntered();
      return new Promise<void>((r) => (relDest = r));
    };
    const pDel1 = Effect.runPromise(hDest.doc.delete());
    await destEnteredP;
    let destSettledDone = false;
    const pDestSettled = hDest.doc.doSettled().then(() => {
      destSettledDone = true;
    });
    const pDel2 = Effect.runPromise(hDest.doc.delete()); // second delete while destroying -> d.do != "teardown"
    await Promise.resolve();
    assert(!destSettledDone, "settled() waits while phase is destroying");
    relDest();
    await Promise.all([pDel1, pDel2, pDestSettled]);
    assert(destSettledDone && hDest.stats().closeAllCalls.length === 1, "concurrent delete while destroying does not re-run teardown");
  }

  // ================================================================ 5. syncDirectory, rememberName, pageText, touch, diskChanged, diskConnected, flush matrix
  {
    // (a) touch() on missing doc does nothing AND does not consume throttle leading edge (kills L601!); rememberName() on missing doc does nothing & returns name!
    const hMiss = makeHarness();
    await hMiss.doc.doTouch();
    const dummyName: DocName = { id: "d1", owner: "ada", title: "T", slug: "t", address: "/ada/t", titleSet: true, slugSet: false };
    const retName = await hMiss.doc.doRemember(dummyName);
    assert(
      hMiss.stats().editedCalls.length === 0 && retName === dummyName && hMiss.stats().putSingleCount === 0,
      "touch/rememberName on missing doc are no-ops and rememberName returns name"
    );
    await Effect.runPromise(hMiss.doc.create("ada", "dm2", { "index.html": "<h1>AfterMiss</h1>" }, "index.html", { expires: null }));
    await hMiss.doc.doTouch();
    await until(() => hMiss.stats().editedCalls.length === 1, 300);
    assert(hMiss.stats().editedCalls[0]!.pageTitle === "AfterMiss", "failed touch() on missing doc did not consume throttle window");

    // A Typst edit changes the source alone. While open the live paper wins, once closed the saved paper wins.
    const paper = makeHarness();
    const wrapper = '<title>Untitled paper</title><main data-typeset="main.typ"></main>';
    const files = { "index.html": wrapper, "main.typ": '#set document(title: "Saved")\n= First' };
    await Effect.runPromise(paper.doc.create("ada", "paper", files, "index.html", { expires: null }));
    await Effect.runPromise(paper.doc.diskConnected());
    paper.doc.pageHtml = wrapper;
    paper.doc.paper = "= The *live* paper <sec>";
    await Effect.runPromise(paper.doc.reopen());
    await paper.doc.doTouch();
    await until(() => paper.stats().editedCalls.length === 2, 300);
    const titles = paper.stats().editedCalls.map((c) => c.pageTitle);
    assert(titles[0] === "Saved" && titles[1] === "The live paper", `Typst directory titles: ${JSON.stringify(titles)}`);

    // (b) Open non-disk doc: touch() syncs directory with modified + room title, updates info.name, calls o.renamed ONLY when r.renamed===true, tolerates r===null!
    const hSync = makeHarness();
    await Effect.runPromise(hSync.doc.create("ada", "dsy", { "index.html": "<h1>StoredOnly</h1>" }, "index.html", { expires: null }));
    hSync.doc.pageHtml = "<h1>LiveRoom</h1>";
    const oSync = (await Effect.runPromise(hSync.doc.reopen()))!;
    await hSync.doc.doTouch();
    await until(() => hSync.stats().editedCalls.length >= 1, 300);
    const e1 = hSync.stats().editedCalls[0]!;
    assert(
      e1.pageTitle === "LiveRoom" &&
        typeof e1.modified === "number" &&
        e1.modified > 0 &&
        (await hSync.doc.doInfo())?.name?.title === "Synced" &&
        oSync.renames.length === 1 &&
        oSync.renames[0]!.title === "Synced",
      `touch synced open room title, modified, info.name, and renamed(): ${JSON.stringify(e1)}`
    );
    // diskChanged & diskConnected on OPEN room dispatch to o.fileChanged & o.catchUp (NOT syncDirectory)!
    const editsBeforeOpenOps = hSync.stats().editedCalls.length;
    await Effect.runPromise(hSync.doc.diskChanged("other.txt"));
    await Effect.runPromise(hSync.doc.diskConnected());
    assert(
      oSync.fileChanges.includes("other.txt") && oSync.caughtUp === 1 && hSync.stats().editedCalls.length === editsBeforeOpenOps,
      "open room routes diskChanged->fileChanged and diskConnected->catchUp"
    );

    // (c) Closed non-disk doc: syncDirectory reads storage ("<h1>StoredOnly</h1>") vs missing file (null), r.renamed=false skips renamed(), r=null skips rememberName!
    const hCl = makeHarness();
    await Effect.runPromise(hCl.doc.create("ada", "dcl", { "index.html": "<h1>StoredOnly</h1>" }, "index.html", { expires: null }));
    hCl.setEditedReply({ renamed: false, title: "NoRename" });
    await Effect.runPromise(hCl.doc.diskConnected());
    assert(
      hCl.stats().editedCalls[0]!.pageTitle === "StoredOnly" &&
        hCl.stats().editedCalls[0]!.modified === null &&
        (await hCl.doc.doInfo())?.name?.title === "NoRename",
      "closed non-disk reads storage pageTitle and remembers name even when renamed=false"
    );
    // Open room with r.renamed=false must NOT call o.renamed(); r=null must NOT overwrite info.name!
    const oCl = (await Effect.runPromise(hCl.doc.reopen()))!;
    await hCl.doc.doTouch();
    await until(() => hCl.stats().editedCalls.length >= 2, 300);
    assert(oCl.renames.length === 0, "renamed=false does not invoke o.renamed");
    await hCl.rawStorage.delete("files/index.html");
    const hMissFile = makeHarness();
    await Effect.runPromise(hMissFile.doc.create("ada", "dmf", { "other.txt": "x" }, "index.html", { expires: null }));
    hMissFile.setEditedReply(null);
    await Effect.runPromise(hMissFile.doc.diskConnected());
    assert(
      hMissFile.stats().editedCalls[0]!.pageTitle === null && (await hMissFile.doc.doInfo())?.name === undefined,
      "missing stored index yields pageTitle=null and r=null skips rememberName"
    );

    // (d) Closed disk doc: only:true vs only:false, non-index diskChanged ignored, index diskChanged reads disk, touch() (fromDisk=false) skips disk, missing deps.disk yields null, open disk doc runs syncDirectory!
    const hDiskOnly = makeHarness({ withDisk: true });
    // A link to just the HTML file must never consult a neighbouring paper, even if storage can see it.
    await hDiskOnly.diskStorage.put(
      "files/index.html",
      new TextEncoder().encode('<title>FromDiskOnly</title><main data-typeset="main.typ"></main>')
    );
    await hDiskOnly.diskStorage.put("files/main.typ", new TextEncoder().encode("= Outside the link"));
    await Effect.runPromise(hDiskOnly.doc.link("ada", "dd1", "index.html", { path: "/d", slug: "d", only: true }));
    await Effect.runPromise(hDiskOnly.doc.diskChanged("other.txt"));
    assert(hDiskOnly.stats().editedCalls.length === 0, "closed diskChanged(non-index) does not syncDirectory");
    await Effect.runPromise(hDiskOnly.doc.diskChanged("index.html"));
    assert(
      hDiskOnly.stats().editedCalls.length === 1 &&
        hDiskOnly.stats().editedCalls[0]!.pageTitle === "FromDiskOnly" &&
        hDiskOnly.stats().diskOnlyArgs[0] === "index.html",
      "single-file link reads only the wrapper title, never the adjacent paper"
    );
    // Missing file on disk yields pageTitle=null
    await hDiskOnly.diskStorage.delete("files/index.html");
    await Effect.runPromise(hDiskOnly.doc.diskConnected());
    assert(hDiskOnly.stats().editedCalls[1]!.pageTitle === null, "missing disk file yields pageTitle=null");

    // Folder disk doc (only:false): diskConnected passes null to disk.storage; touch() (fromDisk=false) does NOT touch disk.storage!
    const hDiskDir = makeHarness({ withDisk: true });
    await hDiskDir.diskStorage.put("files/index.html", new TextEncoder().encode("<h1>FromDiskDir</h1>"));
    await Effect.runPromise(hDiskDir.doc.link("ada", "dd2", "index.html", { path: "/d2", slug: "d2", only: false }));
    await hDiskDir.doc.doTouch();
    await until(() => hDiskDir.stats().editedCalls.length >= 1, 300);
    assert(
      hDiskDir.stats().diskOnlyArgs.length === 0 && hDiskDir.stats().editedCalls[0]!.pageTitle === null,
      "touch() on closed disk doc has fromDisk=false and skips disk.storage"
    );
    await Effect.runPromise(hDiskDir.doc.diskConnected());
    assert(
      hDiskDir.stats().diskOnlyArgs[0] === null && hDiskDir.stats().editedCalls[1]!.pageTitle === "FromDiskDir",
      "diskConnected() on folder disk doc passes null to disk.storage and reads title"
    );
    // Opening a disk doc triggers syncDirectory() on open (kills L707!)
    const editsBeforeDiskOpen = hDiskDir.stats().editedCalls.length;
    await Effect.runPromise(hDiskDir.doc.reopen());
    await until(() => hDiskDir.stats().editedCalls.length > editsBeforeDiskOpen, 300);
    assert(hDiskDir.stats().editedCalls.length > editsBeforeDiskOpen, "opening a disk doc calls syncDirectory");

    // Disk doc without deps.disk returns pageTitle=null cleanly
    const hNoDiskDep = makeHarness({ withDisk: false });
    await Effect.runPromise(hNoDiskDep.doc.link("ada", "dd3", "index.html", { path: "/d3", slug: "d3" }));
    await Effect.runPromise(hNoDiskDep.doc.diskConnected());
    assert(hNoDiskDep.stats().editedCalls[0]!.pageTitle === null, "closed disk doc without deps.disk yields pageTitle=null");
  }

  // ================================================================ 6. idleGo() without & with closeIdleMs
  {
    // (a) Without closeIdleMs: activity() INSIDE hold() doesn't decrement busy (kills L377!); hold() increments busy (wake postpones) & release decrements busy back to 0 (subsequent wake destroys!)
    const hNoIdle = makeHarness();
    await Effect.runPromise(hNoIdle.doc.create("ada", "dni", { "index.html": "<p>x</p>" }, "index.html", { expires: Date.now() + 60_000 }));
    await Effect.runPromise(hNoIdle.doc.reopen());
    await Effect.runPromise(
      hNoIdle.doc.hold(
        Effect.suspend(() => {
          hNoIdle.doc.activity();
          return hNoIdle.doc.wake();
        })
      )
    ); // activity() must keep busy=1 -> postpones!
    assert(
      (await hNoIdle.doc.doInfo()) != null && hNoIdle.doc.isOpen(),
      "activity() inside hold keeps busy=1 so wake postpones & doc stays open without closeIdleMs"
    );
    // Now released (busy=0): wake() MUST destroy!
    await Effect.runPromise(hNoIdle.doc.wake());
    assert((await hNoIdle.doc.doInfo()) === null, "wake after hold release sees busy=0 and destroys unedited doc");

    // (b) With closeIdleMs: separate cutFail test (flushFail=false -> cutCalls>=2 kills L387 quiet:false->true!), separate flushFail test (flushCalls>=2), reopen after close, and disk doc with cutFail stays open!
    const hCutFail = makeHarness({ closeIdleMs: 3 });
    await Effect.runPromise(hCutFail.doc.create("ada", "dcf", { "index.html": "<p>x</p>" }, "index.html", { expires: null }));
    hCutFail.doc.cutFailNext = true;
    await Effect.runPromise(hCutFail.doc.reopen());
    await until(() => !hCutFail.doc.isOpen(), 400);
    assert(
      hCutFail.doc.cutCalls >= 2 && hCutFail.doc.flushCalls === 1 && hCutFail.doc.closedCbCount === 1,
      `cut failure retries before flushing: cut=${hCutFail.doc.cutCalls} flush=${hCutFail.doc.flushCalls}`
    );
    const o2 = await Effect.runPromise(hCutFail.doc.reopen());
    assert(o2 != null && hCutFail.doc.openCount === 2 && hCutFail.doc.isOpen(), "reopen after idle close opens fresh room");
    await Effect.runPromise(hCutFail.doc.delete());

    const hFlushFail = makeHarness({ closeIdleMs: 3 });
    await Effect.runPromise(hFlushFail.doc.create("ada", "dff", { "index.html": "<p>x</p>" }, "index.html", { expires: null }));
    hFlushFail.doc.flushFailNext = true;
    await Effect.runPromise(hFlushFail.doc.reopen());
    await until(() => !hFlushFail.doc.isOpen(), 400);
    assert(
      hFlushFail.doc.flushCalls >= 2 && hFlushFail.doc.closedCbCount === 1,
      `flush failure retries before closing: flush=${hFlushFail.doc.flushCalls}`
    );
    await Effect.runPromise(hFlushFail.doc.delete());

    // Disk doc with closeIdleMs (both cutFail and cutOk): stays open and never flushes!
    const hDiskIdle = makeHarness({ closeIdleMs: 3 });
    await Effect.runPromise(hDiskIdle.doc.link("ada", "ddi", "index.html", { path: "/di", slug: "di" }));
    hDiskIdle.doc.cutFailNext = true;
    await Effect.runPromise(hDiskIdle.doc.reopen());
    await until(() => hDiskIdle.doc.cutCalls >= 1, 300);
    hDiskIdle.doc.activity();
    await until(() => hDiskIdle.doc.cutCalls >= 2, 300);
    assert(hDiskIdle.doc.isOpen() && hDiskIdle.doc.flushCalls === 0 && hDiskIdle.doc.closedCbCount === 0, "disk doc never closes on idle");
    await Effect.runPromise(hDiskIdle.doc.delete());
  }
}
