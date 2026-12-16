// Oracles for Document Life (later fiber timer, document lifecycle, and async races).
// Owned modules: document/life/later.ts, document/life/document.ts.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { Document, type DocumentDeps, type DocumentDirectory, type DocumentInfo, type Open } from "../../../document/life/document.ts";
import { later, stop } from "../../../document/life/later.ts";
import type { BlobRef } from "../../../document/store/blobs.ts";
import { manualClock } from "../../../tests/helpers/clock.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { until } from "../../../tests/helpers/until.ts";
import { defineOracle, differs, pass, scheduleFrom, type OracleTarget } from "../index.ts";
import { runLifeDocumentDeepChecks } from "./life-document-checks.ts";
import { initialToyDoc, toyDocExpiry, toyLater } from "./toy.ts";

// ============================================================================
// 3. Later fiber timer differential (`document/life/later.ts`)
// ============================================================================

const LaterSchema = Schema.Struct({
  extensions: Schema.Array(Schema.Literals([0, 2, 4])).check(Schema.isMaxLength(3)),
  cancelAt: Schema.Literals(["none", "before-first", "during-ext"]),
});
type LaterCase = typeof LaterSchema.Type;

async function driveRealLater(c: LaterCase, observe: (cp: string, val: unknown) => void): Promise<void> {
  const mc = manualClock();
  let polls = 0;
  let fired = false;
  let cancelExt = false;

  const initialMs = c.cancelAt === "before-first" ? 100 : 10;
  const fib = later(
    initialMs,
    () => {
      fired = true;
    },
    () => {
      const idx = polls++;
      const w = c.extensions[idx] ?? 0;
      if (c.cancelAt === "during-ext" && w > 0) {
        cancelExt = true;
        return 100;
      }
      return w;
    },
    mc.clock
  );

  const hasFiber = fib != null;
  if (c.cancelAt === "before-first") {
    await mc.tick();
    stop(fib);
    await mc.tick();
    // Advance past initialMs: a broken no-op stop() fires then() here.
    await mc.advance(500);
  } else if (c.cancelAt === "during-ext") {
    await mc.advance(initialMs);
    if (cancelExt) {
      stop(fib);
      await mc.tick();
    }
    // Advance past the 100 ms extension (and any remaining delays): a broken no-op stop() fires then() here.
    await mc.advance(500);
  } else {
    await mc.advance(500);
  }

  observe("out", { fired, polls, hasFiber });
}

defineOracle<LaterCase, LaterCase, { fired: boolean; polls: number; hasFiber: boolean }>({
  id: "workspace.later",
  owns: ["document/life/later.ts"],
  law: {
    id: "workspace.later",
    statement:
      "later returns a live fiber, sleeps ms, loops while more() > 0, invokes then() once complete, and stop() prevents firing when interrupted.",
    authority: "document/life/later.ts",
  },
  arbitrary: Arbitrary.schema(LaterSchema),
  histories: {
    fixedSeeds: [0],
    runs: 10,
    fixed: [
      { name: "fire-after-extensions", history: { extensions: [2, 2, 0], cancelAt: "none" } },
      { name: "cancel-before-first", history: { extensions: [0], cancelAt: "before-first" } },
      { name: "cancel-during-extension", history: { extensions: [2, 2], cancelAt: "during-ext" } },
    ],
  },
  targets: [
    { name: "real", kind: "real", drive: driveRealLater },
    { name: "toy", kind: "toy", drive: (c, o) => o("out", { ...toyLater(c.extensions, c.cancelAt), hasFiber: true }) },
  ],
  differential: { against: ["real", "toy"] },
  model: (c) => ({ ...toyLater(c.extensions, c.cancelAt), hasFiber: true }),
  check: (_p, trace, expected) => differs("workspace.later", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
});

// ============================================================================
// 4. Document lifecycle & async races (`document/life/document.ts`)
// ============================================================================

const DocOpSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("create"),
    scratch: Schema.Boolean,
    modified: Schema.Boolean,
    expires: Schema.Boolean,
    withBlob: Schema.Boolean,
  }),
  Schema.Struct({ op: Schema.Literal("link"), only: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("reopen") }),
  Schema.Struct({ op: Schema.Literal("touch") }),
  Schema.Struct({ op: Schema.Literal("keep") }),
  Schema.Struct({
    op: Schema.Literal("wake"),
    setting: Schema.Literals(["none", "hours"]),
    tabs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  }),
  Schema.Struct({ op: Schema.Literal("delete") }),
  Schema.Struct({ op: Schema.Literal("diskChanged"), isIndex: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("diskConnected") }),
  Schema.Struct({ op: Schema.Literal("flush") }),
]);

const DocHistorySchema = Schema.Struct({
  ops: Schema.Array(DocOpSchema).check(Schema.isMaxLength(10)),
});
type DocHistory = typeof DocHistorySchema.Type;

class TestDoc extends Document<Open & { closed: boolean; flushed: number; caughtUp: number; fileChanges: string[]; renames: string[] }> {
  openCount = 0;
  openFailNext = false;
  cutFailNext = false;
  flushFailNext = false;
  quietFlag = true;
  madeCount = 0;
  forgetCount = 0;
  resetCount = 0;
  closedCbCount = 0;
  pageHtml = "<h1>Hello</h1>";
  openDelay: (() => Promise<void>) | null = null;

  protected async open(_info: DocumentInfo) {
    if (this.openDelay) await this.openDelay();
    if (this.openFailNext) {
      this.openFailNext = false;
      throw new Error("open boom");
    }
    this.openCount++;
    const self = this;
    const o = {
      closed: false,
      flushed: 0,
      caughtUp: 0,
      fileChanges: [] as string[],
      renames: [] as string[],
      close: async () => {
        o.closed = true;
      },
      flush: async () => {
        o.flushed++;
        if (self.flushFailNext) {
          self.flushFailNext = false;
          throw new Error("flush boom");
        }
        return true;
      },
      text: async (path: string) => (path === "index.html" ? self.pageHtml : null),
      renamed: (n: { title: string }) => {
        o.renames.push(n.title);
      },
      fileChanged: (path: string) =>
        Effect.sync(() => {
          o.fileChanges.push(path);
        }),
      catchUp: async () => {
        o.caughtUp++;
      },
    };
    return o;
  }
  protected onOpen() {}
  protected onClose() {
    this.closedCbCount++;
  }
  protected quiet() {
    return this.quietFlag;
  }
  protected async cut() {
    if (this.cutFailNext) {
      this.cutFailNext = false;
      throw new Error("cut boom");
    }
  }
  protected made(_info: DocumentInfo, _files: Map<string, Uint8Array | BlobRef>) {
    return Effect.sync(() => {
      this.madeCount++;
    });
  }
  protected forget() {
    this.forgetCount++;
  }
  protected reset() {
    this.resetCount++;
  }
  async doTouch() {
    await this.touch();
  }
  async doRemember(name: { id: string; owner: string; title: string; slug: string; address: string; titleSet: boolean; slugSet: boolean }) {
    return this.rememberName(name);
  }
  async doInfo() {
    return this.readInfo();
  }
  get isLoading() {
    return this.loading;
  }
}

function makeDocHarness(opts?: { closeIdleMs?: number; withBlobs?: boolean }) {
  const storage = new MemoryStorage();
  const diskStorage = new MemoryStorage();
  const blobs = opts?.withBlobs ? new MemoryBlobs() : undefined;
  let tabsCount = 0;
  let tabsClosed = 0;
  let keptCalls = 0;
  let removedCalls = 0;
  let sitesForgotten = 0;
  let deleteAfterHours: number | null = 24;
  let editedCalls = 0;
  let setExpiresCalls: (number | null)[] = [];
  let diskOnlyArgs: (string | null)[] = [];

  const directory: DocumentDirectory = {
    get: async () => null,
    rename: async () => ({
      doc: { id: "d1", owner: "ada", title: "Hello", slug: "hello", titleSet: false, slugSet: false },
    }),
    add: async (row) => ({
      doc: { id: row.id, owner: row.owner, title: row.title, slug: row.slug ?? "hello", titleSet: false, slugSet: !!row.slugSet },
    }),
    edited: async () => {
      editedCalls++;
      return {
        doc: { id: "d1", owner: "ada", title: "Hello", slug: "hello", titleSet: false, slugSet: false },
        renamed: true,
      };
    },
    setPages: async () => {},
    setExpires: async (_id, exp) => {
      setExpiresCalls.push(exp);
    },
    keep: async () => {
      keptCalls++;
    },
    remove: async () => {
      removedCalls++;
    },
    decide: async () => "owner",
    permissions: async () => [],
    activity: { add: async () => {}, mergeFellBack: async () => {} },
    config: { get: async () => deleteAfterHours },
  };

  const deps: DocumentDeps = {
    storage,
    reanchor: () => {},
    directory,
    tabs: {
      count: () => tabsCount,
      closeAll: () => {
        tabsClosed++;
      },
    },
    sandbox: async () => null,
    descriptionKey: async () => "",
    sites: {
      forget: async () => {
        sitesForgotten++;
      },
    },
    disk: {
      storage: (o) => {
        diskOnlyArgs.push(o);
        return diskStorage;
      },
    },
    timing: { idleMs: 100, maxMs: 500, ...(opts?.closeIdleMs != null ? { closeIdleMs: opts.closeIdleMs } : {}) },
    background: () => {},
    log: () => {},
    blobs,
  };

  const doc = new TestDoc(deps);
  return {
    doc,
    storage,
    diskStorage,
    setTabs: (n: number) => (tabsCount = n),
    setHours: (h: number | null) => (deleteAfterHours = h),
    stats: () => ({ tabsClosed, keptCalls, removedCalls, sitesForgotten, editedCalls, setExpiresCalls, diskOnlyArgs }),
  };
}

function runToyDocLife(h: DocHistory) {
  const s = initialToyDoc();
  const stepResults: unknown[] = [];

  for (const op of h.ops) {
    switch (op.op) {
      case "create": {
        if (s.exists) {
          stepResults.push({ op: "create", created: false });
        } else {
          s.exists = true;
          s.owner = "ada";
          s.index = "index.html";
          s.diskPath = null;
          s.scratch = op.scratch;
          s.modified = op.modified;
          s.alarmSet = op.expires;
          stepResults.push({ op: "create", created: true });
        }
        break;
      }
      case "link": {
        s.exists = true;
        s.owner = s.owner ?? "ada";
        s.index = "index.html";
        s.diskPath = "/tmp/p";
        s.alarmSet = false;
        stepResults.push({ op: "link", slug: "p" });
        break;
      }
      case "reopen": {
        if (s.exists) s.open = true;
        stepResults.push({ op: "reopen", opened: s.exists });
        break;
      }
      case "touch": {
        if (s.exists) {
          const exp = toyDocExpiry(s);
          if (exp === "unedited") s.alarmSet = false;
          s.modified = true;
        }
        stepResults.push({ op: "touch" });
        break;
      }
      case "keep": {
        if (!s.exists) {
          stepResults.push({ op: "keep", ok: false });
        } else {
          const exp = toyDocExpiry(s);
          if (exp === "scratch") {
            s.scratch = false;
            s.modified = true;
            s.alarmSet = false;
            s.keptCalls++;
          } else if (exp === "kept") {
            s.keptCalls++;
          }
          stepResults.push({ op: "keep", ok: true });
        }
        break;
      }
      case "wake": {
        const exp = toyDocExpiry(s);
        if (s.exists && exp !== "kept") {
          if (op.setting === "none") {
            // neverExpires
          } else if (exp === "scratch") {
            s.exists = false;
            s.open = false;
            s.index = null;
            s.diskPath = null;
            s.alarmSet = false;
            s.tabsClosed++;
            s.removedCalls++;
            s.sitesForgotten++;
          } else if (op.tabs > 0) {
            s.alarmSet = true;
          } else {
            s.exists = false;
            s.open = false;
            s.index = null;
            s.diskPath = null;
            s.alarmSet = false;
            s.tabsClosed++;
            s.removedCalls++;
            s.sitesForgotten++;
          }
        }
        stepResults.push({ op: "wake" });
        break;
      }
      case "delete": {
        if (!s.exists) {
          stepResults.push({ op: "delete", ok: false });
        } else {
          s.exists = false;
          s.open = false;
          s.index = null;
          s.diskPath = null;
          s.scratch = false;
          s.modified = false;
          s.alarmSet = false;
          s.tabsClosed++;
          s.removedCalls++;
          s.sitesForgotten++;
          stepResults.push({ op: "delete", ok: true });
        }
        break;
      }
      case "diskChanged":
      case "diskConnected":
      case "flush":
        stepResults.push({ op: op.op });
        break;
    }
  }

  return {
    stepResults,
    exists: s.exists,
    index: s.index,
    diskPath: s.diskPath,
    isOpen: s.open,
    alarmSet: s.alarmSet,
    keptCalls: s.keptCalls,
    removedCalls: s.removedCalls,
    sitesForgotten: s.sitesForgotten,
    tabsClosed: s.tabsClosed,
  };
}

async function driveRealDocLife(h: DocHistory, observe: (cp: string, val: unknown) => void): Promise<void> {
  const harness = makeDocHarness({ withBlobs: true });
  const { doc, storage, diskStorage, setTabs, setHours, stats } = harness;
  await diskStorage.put("files/index.html", new TextEncoder().encode("<h1>Disk Title</h1>"));

  const stepResults: unknown[] = [];
  for (const op of h.ops) {
    switch (op.op) {
      case "create": {
        const filesArg: Record<string, string | Uint8Array> = { "index.html": "<h1>Hello</h1>" };
        if (op.withBlob) filesArg["pic.png"] = new Uint8Array([137, 80, 78, 71, 0, 1, 2]);
        const created = await Effect.runPromise(
          doc.create("Ada", "d1", filesArg, "index.html", {
            expires: op.expires ? Date.now() + 60_000 : null,
            ...(op.modified ? { modified: 1000 } : {}),
            ...(op.scratch ? { scratch: true } : {}),
          })
        );
        stepResults.push({ op: "create", created });
        break;
      }
      case "link": {
        const row = await Effect.runPromise(
          doc.link("Ada", "d1", "index.html", { path: "/tmp/p", slug: "p", ...(op.only ? { only: true } : {}) })
        );
        stepResults.push({ op: "link", slug: row.slug });
        break;
      }
      case "reopen": {
        const opened = await Effect.runPromise(doc.reopen());
        stepResults.push({ op: "reopen", opened: opened != null });
        break;
      }
      case "touch": {
        await doc.doTouch();
        stepResults.push({ op: "touch" });
        break;
      }
      case "keep": {
        const ok = await Effect.runPromise(doc.keep());
        stepResults.push({ op: "keep", ok });
        break;
      }
      case "wake": {
        setHours(op.setting === "none" ? null : 24);
        setTabs(op.tabs);
        await Effect.runPromise(doc.wake());
        stepResults.push({ op: "wake" });
        break;
      }
      case "delete": {
        const ok = await Effect.runPromise(doc.delete());
        stepResults.push({ op: "delete", ok });
        break;
      }
      case "diskChanged": {
        await Effect.runPromise(doc.diskChanged(op.isIndex ? "index.html" : "other.txt"));
        stepResults.push({ op: "diskChanged" });
        break;
      }
      case "diskConnected": {
        await Effect.runPromise(doc.diskConnected());
        stepResults.push({ op: "diskConnected" });
        break;
      }
      case "flush": {
        await Effect.runPromise(doc.flush());
        stepResults.push({ op: "flush" });
        break;
      }
    }
  }

  const alarmBeforeClean = (await storage.getAlarm()) != null;
  await storage.deleteAlarm();
  const idx = await Effect.runPromise(doc.index());
  const dpath = await Effect.runPromise(doc.diskPath());
  const st = stats();

  observe("trace", {
    stepResults,
    exists: idx != null,
    index: idx,
    diskPath: dpath,
    isOpen: doc.isOpen(),
    alarmSet: alarmBeforeClean,
    keptCalls: st.keptCalls,
    removedCalls: st.removedCalls,
    sitesForgotten: st.sitesForgotten,
    tabsClosed: st.tabsClosed,
  });
}

defineOracle<DocHistory, DocHistory, ReturnType<typeof runToyDocLife>>({
  id: "workspace.life-document",
  owns: ["document/life/document.ts"],
  law: {
    id: "workspace.life-document",
    statement:
      "Document lifecycle (create, link, reopen, touch, keep, wake, delete, disk ops, flush) transitions storage, alarms, directory hooks, and open state identically to ToyDocState.",
    authority: "document/life/document.ts",
  },
  arbitrary: Arbitrary.schema(DocHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 25,
    fixed: [
      {
        name: "create-scratch-keep-reopen-delete",
        history: {
          ops: [
            { op: "create", scratch: true, modified: false, expires: true, withBlob: true },
            { op: "create", scratch: false, modified: false, expires: false, withBlob: false },
            { op: "keep" },
            { op: "reopen" },
            { op: "touch" },
            { op: "flush" },
            { op: "delete" },
            { op: "delete" },
          ],
        },
      },
      {
        name: "wake-neverExpires-postpone-then-destroy",
        history: {
          ops: [
            { op: "create", scratch: false, modified: false, expires: true, withBlob: false },
            { op: "wake", setting: "none", tabs: 0 },
            { op: "wake", setting: "hours", tabs: 1 },
            { op: "wake", setting: "hours", tabs: 0 },
          ],
        },
      },
      {
        name: "scratch-wake-destroys-and-touch-keeps-unedited",
        history: {
          ops: [
            { op: "create", scratch: true, modified: false, expires: true, withBlob: false },
            { op: "wake", setting: "hours", tabs: 1 },
            { op: "create", scratch: false, modified: false, expires: true, withBlob: false },
            { op: "touch" },
            { op: "keep" },
          ],
        },
      },
      {
        name: "link-disk-and-disk-events",
        history: {
          ops: [
            { op: "link", only: true },
            { op: "diskChanged", isIndex: true },
            { op: "diskConnected" },
            { op: "reopen" },
            { op: "diskChanged", isIndex: false },
            { op: "diskConnected" },
            { op: "delete" },
          ],
        },
      },
    ],
  },
  targets: [
    { name: "real", kind: "real", drive: driveRealDocLife },
    { name: "toy", kind: "toy", drive: (h, o) => o("trace", runToyDocLife(h)) },
  ],
  differential: { against: ["real", "toy"] },
  model: (h) => runToyDocLife(h),
  check: (_p, trace, expected) =>
    differs("workspace.life-document", "trace", trace.find((o) => o.checkpoint === "trace")?.value, expected) ?? pass,
});

// ============================================================================
// 5. Document async races, batching, naming & idle-close recovery (`document/life/document.ts`)
// ============================================================================

const DocRaceSchema = Schema.Struct({
  kind: Schema.Literals([
    "open-vs-delete",
    "concurrent-reopen",
    "open-fail-then-retry",
    "idle-cut-flush-failure-recovers",
    "create-many-and-blobref-and-remember-name",
    "hold-no-idle-and-wake-busy",
  ]),
  choices: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))).check(Schema.isMinLength(2), Schema.isMaxLength(6)),
});
type DocRaceCase = typeof DocRaceSchema.Type;

const realDocRaceTarget: OracleTarget<DocRaceCase> = {
  name: "real",
  kind: "real",
  async drive(c, observe) {
    if (c.kind === "open-vs-delete") {
      const sched = scheduleFrom(c.choices);
      const { doc, storage } = makeDocHarness();
      await Effect.runPromise(doc.create("ada", "d1", { "index.html": "<p>x</p>" }, "index.html", { expires: null }));
      doc.openDelay = () => sched.schedule(Promise.resolve(), "open delay", "open");
      const pOpen = Effect.runPromise(doc.reopen());
      const pDel = sched.schedule(Promise.resolve(), "del start", "del").then(() => Effect.runPromise(doc.delete()));
      await sched.waitIdle();
      const [opened, deleted] = await Promise.all([pOpen, pDel]);
      await storage.deleteAlarm();
      const afterIdx = await Effect.runPromise(doc.index());
      observe("out", { ok: deleted === true && !doc.isOpen() && afterIdx === null && (opened == null || opened.closed) });
      return;
    }
    if (c.kind === "concurrent-reopen") {
      const sched = scheduleFrom(c.choices);
      const { doc } = makeDocHarness();
      await Effect.runPromise(doc.create("ada", "d1", { "index.html": "<p>x</p>" }, "index.html", { expires: null }));
      doc.openDelay = () => sched.schedule(Promise.resolve(), "open delay", "open");
      const p1 = Effect.runPromise(doc.reopen());
      const loadingDuring = doc.isLoading;
      const p2 = Effect.runPromise(doc.reopen());
      await sched.waitIdle();
      const [r1, r2] = await Promise.all([p1, p2]);
      observe("out", { ok: loadingDuring && r1 != null && r1 === r2 && doc.openCount === 1 });
      return;
    }
    if (c.kind === "open-fail-then-retry") {
      const { doc } = makeDocHarness();
      await Effect.runPromise(doc.create("ada", "d1", { "index.html": "<p>x</p>" }, "index.html", { expires: null }));
      doc.openFailNext = true;
      const fail1 = await Effect.runPromise(Effect.result(doc.reopen()));
      const ok2 = await Effect.runPromise(Effect.result(doc.reopen()));
      observe("out", { ok: fail1._tag === "Failure" && ok2._tag === "Success" && ok2.success != null && doc.isOpen() });
      return;
    }
    if (c.kind === "create-many-and-blobref-and-remember-name") {
      const { doc, storage } = makeDocHarness({ withBlobs: true });
      const filesObj: Record<string, string | BlobRef> = { "index.html": "<h1>Many</h1>" };
      for (let i = 0; i < 130; i++) filesObj[`f${i}.txt`] = `body-${i}`;
      filesObj["ref.bin"] = { hash: "a".repeat(64), size: 10, at: 1000 };
      const ok = await Effect.runPromise(doc.create("Ada", "d1", filesObj, "index.html", { expires: null }));
      const name = { id: "d1", owner: "ada", title: "Renamed", slug: "renamed", address: "/ada/renamed", titleSet: true, slugSet: false };
      await doc.doRemember(name);
      await doc.doRemember(name); // Same name -> no-op write
      const info = await doc.doInfo();
      const info2 = await doc.doInfo(); // cached
      const refStored = await storage.get<BlobRef>("refs/ref.bin");
      const lastFileStored = await storage.get<Uint8Array>("files/f129.txt");
      // Also verify scratch with preset modified keeps its modified timestamp on keep(), and delete removes info from storage
      const h2 = makeDocHarness();
      await Effect.runPromise(
        h2.doc.create("Ada", "d2", { "index.html": "<p>s</p>" }, "index.html", {
          expires: Date.now() + 60_000,
          scratch: true,
          modified: 12345,
        })
      );
      await Effect.runPromise(h2.doc.keep());
      const keptInfo = await h2.doc.doInfo();
      await Effect.runPromise(h2.doc.delete());
      const infoAfterDel = await h2.storage.get("info");
      // Verify wake with setting=null calls setExpires(id, null)
      const h3 = makeDocHarness();
      h3.setHours(null);
      await Effect.runPromise(h3.doc.create("Ada", "d3", { "index.html": "<p>w</p>" }, "index.html", { expires: Date.now() + 60_000 }));
      await Effect.runPromise(h3.doc.wake());
      const neverExp = h3.stats().setExpiresCalls.includes(null);
      await h3.storage.deleteAlarm();
      observe("out", {
        ok:
          ok &&
          info === info2 &&
          info?.name?.title === "Renamed" &&
          refStored?.hash === "a".repeat(64) &&
          lastFileStored != null &&
          doc.madeCount === 1 &&
          keptInfo?.modified === 12345 &&
          keptInfo?.scratch === undefined &&
          infoAfterDel === undefined &&
          neverExp,
      });
      return;
    }
    if (c.kind === "hold-no-idle-and-wake-busy") {
      const { doc, storage, stats } = makeDocHarness(); // closeIdleMs unset!
      await Effect.runPromise(doc.create("ada", "d1", { "index.html": "<p>x</p>" }, "index.html", { expires: Date.now() + 60_000 }));
      // While held (`busy === 1`), wake() MUST postpone instead of destroying!
      await Effect.runPromise(doc.hold(doc.wake()));
      const existsAfterBusyWake = (await Effect.runPromise(doc.index())) === "index.html";
      const postponed = stats().setExpiresCalls.some((e) => e != null && e > Date.now());
      await storage.deleteAlarm();
      observe("out", { ok: existsAfterBusyWake && postponed });
      return;
    }
    // Idle close when cut() and then flush() reject must recover cleanly and eventually close!
    const { doc } = makeDocHarness({ closeIdleMs: 1 });
    await Effect.runPromise(doc.create("ada", "d1", { "index.html": "<p>x</p>" }, "index.html", { expires: null }));
    doc.cutFailNext = true;
    doc.flushFailNext = true;
    await Effect.runPromise(doc.reopen());
    await Effect.runPromise(doc.hold(Effect.void));
    await until(() => !doc.isOpen(), 400);
    observe("out", { ok: !doc.isOpen() && doc.closedCbCount === 1 });
  },
};

defineOracle<DocRaceCase, DocRaceCase, { ok: boolean }>({
  id: "workspace.life-races",
  owns: ["document/life/document.ts"],
  law: {
    id: "workspace.life-races",
    statement:
      "Concurrent open/delete and reopen races preserve single-load & clean teardown, create batches >128 files & BlobRefs, hold guards wake without closeIdleMs, and idle-close recovers from cut/flush rejections.",
    authority: "document/life/document.ts",
  },
  arbitrary: Arbitrary.schema(DocRaceSchema),
  histories: {
    fixedSeeds: [0],
    runs: 15,
    fixed: [
      { name: "open-vs-delete-01", history: { kind: "open-vs-delete", choices: [0, 1] } },
      { name: "open-vs-delete-10", history: { kind: "open-vs-delete", choices: [1, 0] } },
      { name: "concurrent-reopen", history: { kind: "concurrent-reopen", choices: [0, 0] } },
      { name: "open-fail-then-retry", history: { kind: "open-fail-then-retry", choices: [0, 0] } },
      {
        name: "create-many-and-blobref-and-remember-name",
        history: { kind: "create-many-and-blobref-and-remember-name", choices: [0, 0] },
      },
      { name: "hold-no-idle-and-wake-busy", history: { kind: "hold-no-idle-and-wake-busy", choices: [0, 0] } },
      { name: "idle-cut-flush-failure-recovers", history: { kind: "idle-cut-flush-failure-recovers", choices: [0, 0] } },
    ],
  },
  targets: [realDocRaceTarget],
  model: () => ({ ok: true }),
  check: (_p, trace, expected) =>
    differs("workspace.life-races", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
  determinism: false,
});

defineOracle<"run", "run", { ok: boolean }>({
  id: "workspace.life-document-deep",
  owns: ["document/life/document.ts"],
  law: {
    id: "workspace.life-document-deep",
    statement:
      "Document record caching, updateInfo writes, blob/batch creation, link/addRow fields, keep/wake/destroy hooks, phase current/settled/shutDown guards, directory titles from HTML or the live or saved Typst source, and idle-close recovery hold across every branch.",
    authority: "document/life/document.ts",
  },
  histories: { fixed: [{ name: "all-life-document-deep", history: "run" }] },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (_h, observe) => {
        await runLifeDocumentDeepChecks();
        observe("out", { ok: true });
      },
    },
  ],
  model: () => ({ ok: true }),
  check: (_p, trace, expected) =>
    differs("workspace.life-document-deep", "out", trace.find((o) => o.checkpoint === "out")?.value, expected) ?? pass,
  determinism: false,
});
