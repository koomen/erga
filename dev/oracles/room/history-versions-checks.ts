// Boundary & invariant checks for history-versions-laws.ts:
// document/history/versions.ts and document/history/history.ts.

import * as Effect from "effect/Effect";
import { History, type Open as HistoryOpen } from "../../../document/history/history.ts";
import {
  cleanDescription,
  fallbackDescription,
  publicVersion,
  unifiedDiff,
  versionNumber,
  Versions,
} from "../../../document/history/versions.ts";
import type { DocumentDeps, DocumentDirectory, DocumentInfo, FileData } from "../../../document/life/document.ts";
import { later, stop } from "../../../document/life/later.ts";
import { TEXT_MAX } from "../../../document/model/content.ts";
import { type BlobRef } from "../../../document/store/blobs.ts";
import { kvOf, type KV } from "../../../document/store/storage.ts";
import { MemoryBlobs, MemoryStorage } from "../../../tests/helpers/memory-store.ts";

const enc = (s: string) => new TextEncoder().encode(s);

function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

// ============================================================================
// 1. Versions boundaries (`document/history/versions.ts`)
// ============================================================================

export async function checkVersionsBoundaries(): Promise<void> {
  // versionNumber edge cases: null/undefined/empty/whitespace/zero/negative/float/9-digit
  check(versionNumber(null) === null && versionNumber(undefined) === null && versionNumber("") === null, "versionNumber null/empty");
  check(versionNumber("v1") === 1 && versionNumber("  v99999999  ") === 99_999_999, "versionNumber valid strings");
  check(versionNumber("v100000000") === null && versionNumber(0) === null && versionNumber(-3) === null, "versionNumber bounds");

  // KV key padding ("versions/00000001"), cache hits/misses, latest when head=0, grantIds & folders presence/omission
  const st = new MemoryStorage();
  const baseKv = kvOf(st);
  const getCalls: (string | string[])[] = [];
  const spyKv: KV = {
    get: (k: string | string[]) => {
      getCalls.push(Array.isArray(k) ? [...k] : k);
      return (baseKv.get as (key: string | string[]) => Promise<unknown>)(k) as Promise<never>;
    },
    put: (entries) => baseKv.put(entries),
  };

  let clock = 1_700_000_000_000;
  const vs = new Versions(spyKv, () => (clock += 1000));

  // latest when head===0 must NOT call kv.get("versions/00000000")
  getCalls.length = 0;
  check((await Effect.runPromise(vs.latest)) === null, "latest on empty store is null");
  check(getCalls.length === 1 && getCalls[0] === "versions/head", "latest with head=0 only reads versions/head");

  // cut with grantIds (dedup, filter empty, sort) and empty folders (omitted)
  const c1 = (await Effect.runPromise(
    vs.cut(new Map([["index.html", enc("v1")]]), "index.html", ["ada"], "First", [], ["g2", "", "g1", "g2"])
  ))!;
  check(c1.version.grantIds?.join(",") === "g1,g2", "cut deduplicates, filters empty, and sorts grantIds");
  check(!("folders" in c1.version), "cut with empty folders omits folders property");
  check(st.data.has("versions/00000001"), "version key zero-padded to 8 digits");

  const pub1 = publicVersion(c1.version);
  check(pub1.grantIds?.join(",") === "g1,g2", "publicVersion preserves non-empty grantIds");

  // cut with empty grantIds omits grantIds on both StoredVersion and publicVersion
  const c2 = (await Effect.runPromise(vs.cut(new Map([["index.html", enc("v2")]]), "index.html", ["bo"], null, [], [""])))!;
  check(!("grantIds" in c2.version) && !("grantIds" in publicVersion(c2.version)), "empty grantIds omitted on version & publicVersion");

  // cut v3 so we have 3 versions
  const c3 = (await Effect.runPromise(vs.cut(new Map([["index.html", enc("v3")]]), "index.html", ["cy"])))!;
  check(c3.version.n === 3, "v3 cut");

  // Cache hit on warm vs: get(1) and list({ limit: 3 }) make 0 version KV reads
  getCalls.length = 0;
  check((await Effect.runPromise(vs.get(1)))?.n === 1 && getCalls.length === 0, "warm get(1) hits cache without KV read");
  const warmList = await Effect.runPromise(vs.list({ limit: 3 }));
  check(warmList.versions.map((v) => v.n).join(",") === "3,2,1", "warm list returns newest first");
  check(getCalls.length === 1 && getCalls[0] === "versions/head", "warm list skips KV batch get when all cached");

  // Cold instance: get(999) misses without caching undefined; list() fetches missing, caches found, skips n=0, skips hole v2
  await st.put("versions/00000000", { ...c1.version, n: 0, id: "v0" });
  st.data.delete("versions/00000002"); // hole at v2
  const cold = new Versions(spyKv, () => (clock += 1000));

  getCalls.length = 0;
  check((await Effect.runPromise(cold.get(999))) === null, "cold get(999) returns null");
  const readsAfterMiss1 = getCalls.length;
  check((await Effect.runPromise(cold.get(999))) === null && getCalls.length === readsAfterMiss1 + 1, "missing version is not cached");

  getCalls.length = 0;
  check((await Effect.runPromise(cold.get(1)))?.n === 1 && getCalls.length === 1, "cold get(1) reads KV once");
  check((await Effect.runPromise(cold.get(1)))?.n === 1 && getCalls.length === 1, "second cold get(1) hits cache");

  // list() on cold with hole at v2 and bogus v0 in KV
  getCalls.length = 0;
  const coldList = await Effect.runPromise(cold.list({ limit: 10 }));
  check(coldList.versions.map((v) => v.n).join(",") === "3,1" && coldList.total === 3, "list stops at n>0 and skips hole v2");
  const batchReq = getCalls.find((c) => Array.isArray(c)) as string[] | undefined;
  check(batchReq !== undefined && batchReq.join(",") === "versions/00000003,versions/00000002", "list only fetches uncached versions > 0");
  // Second list() must NOT refetch v3 (cached), and MUST still try v2 (not cached as undefined)
  getCalls.length = 0;
  await Effect.runPromise(cold.list({ limit: 10 }));
  const batchReq2 = getCalls.find((c) => Array.isArray(c)) as string[] | undefined;
  check(batchReq2 !== undefined && batchReq2.join(",") === "versions/00000002", "list caches found v3 and does not cache missing v2");

  // file() with Object.prototype key ("toString") makes 0 KV reads; missing blob returns strict null (not undefined)
  const plainV1 = JSON.parse(JSON.stringify(c1.version));
  getCalls.length = 0;
  check(
    (await Effect.runPromise(cold.file(plainV1, "toString"))) === null && getCalls.length === 0,
    "file(toString) guarded by Object.hasOwn with 0 KV reads"
  );
  const ghostV = { ...c1.version, files: { "ghost.txt": "f".repeat(64) } };
  const ghostBytes = await Effect.runPromise(cold.file(ghostV, "ghost.txt"));
  check(ghostBytes === null, "missing KV blob returns strict null (not undefined)");

  // entries() with BlobStore: exact TEXT_MAX boundary (<= returns Uint8Array, > returns BlobRef)
  const blobs = new MemoryBlobs();
  const blobVs = new Versions(kvOf(new MemoryStorage()), () => (clock += 1000), blobs);
  const atMax = new Uint8Array(TEXT_MAX).fill(65); // 'A' * TEXT_MAX
  const overMax = new Uint8Array(TEXT_MAX + 1).fill(66); // 'B' * (TEXT_MAX + 1)
  const cBlob = (await Effect.runPromise(
    blobVs.cut(
      new Map<string, Uint8Array | BlobRef>([
        ["at-max.txt", atMax],
        ["over-max.txt", overMax],
      ]),
      "at-max.txt",
      ["ada"]
    )
  ))!;
  const ents = await Effect.runPromise(blobVs.entries(cBlob.version));
  const eAt = ents.get("at-max.txt");
  const eOver = ents.get("over-max.txt");
  check(eAt instanceof Uint8Array && eAt.length === TEXT_MAX, "text file at exact TEXT_MAX returns Uint8Array");
  check(!(eOver instanceof Uint8Array) && eOver?.size === TEXT_MAX + 1, "text file at TEXT_MAX+1 returns BlobRef");

  // changes() boundaries: Object.hasOwn on changed[], missing blob -> "", existing file header (no "(new file)"),
  // exact 300-char line boundary (+299 chars = 300 not cut; +300 chars = 301 cut), UTF-8 BOM preserved, exact maxChars boundary & remaining slice!
  const chSt = new MemoryStorage();
  const chVs = new Versions(kvOf(chSt), () => (clock += 1000));
  const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc("bom-line")]);
  const ch1 = (await Effect.runPromise(
    chVs.cut(
      new Map([
        ["index.html", enc("hello")],
        ["bom.txt", enc("plain")],
        ["missing-prev.txt", enc("old")],
      ]),
      "index.html",
      ["ada"]
    )
  ))!;
  const line299 = "A".repeat(299); // with '+' prefix -> length 300 (NOT truncated)
  const line300 = "B".repeat(300); // with '+' prefix -> length 301 (truncated to 300 + '…')
  const ch2 = (await Effect.runPromise(
    chVs.cut(
      new Map([
        ["index.html", enc(`hello\n${line299}\n${line300}`)],
        ["bom.txt", bomBytes],
        ["missing-prev.txt", enc("new")],
        ["toString", enc("added-proto-name")],
      ]),
      "index.html",
      ["ada"]
    )
  ))!;
  // Delete blob of missing-prev.txt from ch1 to exercise b ? decoder.decode(b) : ""
  chSt.data.delete("blobs/" + ch1.version.files["missing-prev.txt"]);

  const plainCh1 = JSON.parse(JSON.stringify(ch1.version));
  const chDiff = await Effect.runPromise(chVs.changes(plainCh1, ch2.version));
  check(chDiff.added.join(",") === "toString", "toString added only");
  check(!chDiff.changed.includes("toString"), "toString must NOT appear in changed (Object.hasOwn &&)");
  check(
    chDiff.diff.includes("--- index.html\n") && !chDiff.diff.includes("--- index.html (new file)"),
    "existing changed file omits '(new file)'"
  );
  check(chDiff.diff.includes("--- toString (new file)\n"), "added file gets '(new file)'");
  check(chDiff.diff.includes("+" + line299) && !chDiff.diff.includes("+" + line299 + "…"), "300-char diff line (+299) is NOT truncated");
  check(chDiff.diff.includes("+" + "B".repeat(299) + "…"), "301-char diff line (+300) IS truncated with ellipsis");
  check(chDiff.diff.includes("+bom-line") && !chDiff.diff.includes("\uFEFF"), "UTF-8 BOM stripped (ignoreBOM: false)");
  check(chDiff.diff.includes("+new"), "missing previous blob decodes as empty string");

  // Exact used >= maxChars boundary and maxChars - used slicing (vs maxChars + used)
  const limSt = new MemoryStorage();
  const limVs = new Versions(kvOf(limSt), () => (clock += 1000));
  const lv1 = (await Effect.runPromise(
    limVs.cut(
      new Map([
        ["a.txt", enc("x")],
        ["b.txt", enc("y")],
      ]),
      "a.txt",
      ["ada"]
    )
  ))!;
  const lv2 = (await Effect.runPromise(
    limVs.cut(
      new Map([
        ["a.txt", enc("1".repeat(240))],
        ["b.txt", enc("2".repeat(280))],
      ]),
      "a.txt",
      ["ada"]
    )
  ))!;
  const exactA = await Effect.runPromise(limVs.changes(lv1.version, lv2.version, 10_000));
  const firstPiece = exactA.diff.split("\n\n")[0]!;
  // Set maxChars === firstPiece.length: after file 1, used === maxChars -> file 2 triggers "(and more)" (kills >= vs >!)
  const chExact = await Effect.runPromise(limVs.changes(lv1.version, lv2.version, firstPiece.length));
  check(chExact.diff.includes("(and more)"), "used === maxChars stops before next file");
  // Set maxChars = firstPiece.length + 250: file 2 piece (>290 chars) must be sliced to 250 chars (kills maxChars - used -> maxChars + used!)
  const chSlice = await Effect.runPromise(limVs.changes(lv1.version, lv2.version, firstPiece.length + 250));
  const secondPart = chSlice.diff.split("\n\n")[1]!;
  check(secondPart.length === 250, `second piece must slice to maxChars - used (250), got ${secondPart.length}`);

  // unifiedDiff boundaries: path prefix "/", ranking (changed < added < removed), binary deleted, headers /dev/null,
  // context default vs 0, UTF-8 BOM, multi-file cut ", ", exact max boundaries
  const uBefore = new Map<string, Uint8Array>([
    ["z-changed.txt", enc("1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n")],
    ["a-removed.txt", enc("bye\n")],
    ["old.bin", new Uint8Array([0xff, 0x00, 0xaa])],
    ["dir/in.txt", enc("a")],
    ["dir2/other.txt", enc("x")],
    ["bom.txt", enc("plain")],
  ]);
  const uAfter = new Map<string, Uint8Array>([
    ["z-changed.txt", enc("1\n2\n3\n4\nFIVE\n6\n7\n8\n9\n10\n")],
    ["m-added.txt", enc("hi\n")],
    ["dir/in.txt", enc("b")],
    ["dir2/other.txt", enc("y")],
    ["bom.txt", bomBytes],
  ]);

  // Folder prefix must require "/" so "dir" does NOT match "dir2/other.txt"
  const uDir = unifiedDiff(uBefore, uAfter, { path: "dir" });
  check(uDir.files.join(",") === "dir/in.txt", "path filter requires '/' boundary (excludes dir2/other.txt)");

  // Ranking: changed (0) < added (1) < removed (2), even when paths sort inversely
  const uRank = unifiedDiff(
    new Map([
      ["z-changed.txt", enc("a\n")],
      ["a-removed.txt", enc("b\n")],
    ]),
    new Map([
      ["z-changed.txt", enc("c\n")],
      ["m-added.txt", enc("d\n")],
    ])
  );
  check(uRank.files.join(",") === "z-changed.txt,m-added.txt,a-removed.txt", "unifiedDiff ranks changed < added < removed");
  check(uRank.diff.includes("--- a/z-changed.txt\n+++ b/z-changed.txt"), "changed file headers a/path -> b/path");
  check(!uRank.diff.includes("deleted file z-changed.txt"), "changed file does not get 'deleted file' prefix");
  check(uRank.diff.includes("new file m-added.txt\n--- /dev/null\n+++ b/m-added.txt"), "added file headers /dev/null -> b/path");
  check(uRank.diff.includes("deleted file a-removed.txt\n--- a/a-removed.txt\n+++ /dev/null"), "deleted file headers a/path -> /dev/null");

  // Binary deleted + UTF-8 BOM preserved + default maxChars (50KB) doesn't cut
  const uFull = unifiedDiff(uBefore, uAfter);
  check(uFull.diff.includes("Binary file old.bin deleted (3 -> 0 bytes)"), "binary deleted reports 3 -> 0 bytes");
  check(uFull.diff.includes("+bom-line") && !uFull.diff.includes("\uFEFF"), "unifiedDiff strips UTF-8 BOM (ignoreBOM: false)");
  check(
    !uFull.diff.includes("diff is cut here") && !uFull.diff.includes("The diff stops here"),
    "default 50KB maxChars does not cut small diff"
  );

  // context default (3) vs explicit context (0)
  const uCtxDef = unifiedDiff(uBefore, uAfter, { path: "z-changed.txt" });
  const uCtx0 = unifiedDiff(uBefore, uAfter, { path: "z-changed.txt", context: 0 });
  check(uCtxDef.diff.includes(" 2\n 3\n 4\n-5\n+FIVE\n 6\n 7\n 8") && !uCtxDef.diff.includes(" 1\n"), "default context is 3 lines");
  check(!uCtx0.diff.includes(" 4\n") && uCtx0.diff.includes("-5\n+FIVE"), "context: 0 omits surrounding context lines");

  // Exact maxChars boundaries: piece.length === max (not cut) vs max - 1 (cut); used + piece2.length === max (not cut) vs max - 1 (cut) + ", " join
  const p1Diff = unifiedDiff(new Map([["a.txt", enc("1\n")]]), new Map([["a.txt", enc("2\n")]])).diff;
  const p2Diff = unifiedDiff(new Map([["b.txt", enc("3\n")]]), new Map([["b.txt", enc("4\n")]])).diff;
  const multiBefore = new Map([
    ["a.txt", enc("1\n")],
    ["b.txt", enc("3\n")],
    ["c.txt", enc("5\n")],
  ]);
  const multiAfter = new Map([
    ["a.txt", enc("2\n")],
    ["b.txt", enc("4\n")],
    ["c.txt", enc("6\n")],
  ]);
  const singleExact = unifiedDiff(new Map([["a.txt", enc("1\n")]]), new Map([["a.txt", enc("2\n")]]), { maxChars: p1Diff.length });
  check(!singleExact.diff.includes("diff is cut here"), "piece.length === maxChars must NOT cut");
  const singleOver = unifiedDiff(new Map([["a.txt", enc("1\n")]]), new Map([["a.txt", enc("2\n")]]), { maxChars: p1Diff.length - 1 });
  check(singleOver.diff.includes("diff is cut here"), "piece.length === maxChars + 1 MUST cut");

  const twoExact = unifiedDiff(
    new Map([
      ["a.txt", enc("1\n")],
      ["b.txt", enc("3\n")],
    ]),
    new Map([
      ["a.txt", enc("2\n")],
      ["b.txt", enc("4\n")],
    ]),
    { maxChars: p1Diff.length + p2Diff.length }
  );
  check(!twoExact.diff.includes("The diff stops here"), "used + piece.length === max must NOT stop");
  const multiStop = unifiedDiff(multiBefore, multiAfter, { maxChars: p1Diff.length + p2Diff.length - 1 });
  check(multiStop.diff.includes("Not shown: b.txt, c.txt."), "multi-file stop joins remaining files with ', '");

  // Default 50KB maxChars cuts a >50KB diff (kills opts.maxChars ?? 50*1024 -> opts.maxChars)
  const bigLine = Array.from({ length: 1200 }, (_, i) => `line-${i}-${"x".repeat(45)}`).join("\n");
  const uBig = unifiedDiff(new Map([["big.txt", enc("small\n")]]), new Map([["big.txt", enc(bigLine)]]));
  check(uBig.diff.includes("big.txt's diff is cut here"), "default 50KB maxChars cuts oversized diff");

  // fallbackDescription: changed + removed uses lowercase "removed"
  check(
    fallbackDescription({ changed: ["a.html"], added: [], removed: ["b.html"] }) === "Edited a.html, removed b.html",
    "fallback lowercase removed after changed"
  );
  check(cleanDescription("  \n  hello world  \n second line ") === "hello world", "cleanDescription takes first non-empty line");
}

// ============================================================================
// 2. History boundaries (`document/history/history.ts`)
// ============================================================================

function makeMiniHistory(opts: {
  fileMap: Map<string, Uint8Array>;
  folderSet: Set<string>;
  info: () => DocumentInfo | null;
  setInfo: (next: DocumentInfo | null) => void;
  opened: () => HistoryOpen | null;
  timing?: { idleMs: number; maxMs: number };
  working?: () => boolean;
  refuseWrite?: boolean;
}) {
  const storage = new MemoryStorage();
  const told: unknown[] = [];
  const logs: string[] = [];
  const bgJobs: Promise<unknown>[] = [];
  const writeCalls: { put: string[]; remove: string[] }[] = [];
  const updateInfoSameRef: boolean[] = [];
  let onTell: (() => void) | null = null;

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
  const directory: DocumentDirectory = {
    get: async () => row,
    rename: async () => ({ doc: row }),
    add: async () => ({ doc: row }),
    edited: async () => ({ doc: row, renamed: false }),
    setPages: async () => {},
    setExpires: async () => {},
    keep: async () => {},
    remove: async () => {},
    decide: async () => "owner",
    permissions: async () => [{ login: "ada", role: "owner" }],
    activity: { add: async () => {}, mergeFellBack: async () => {} },
    config: { get: async () => null },
  };
  const deps: DocumentDeps = {
    storage,
    reanchor: () => {},
    directory,
    tabs: { count: () => 0, closeAll: () => {} },
    sandbox: async () => null,
    descriptionKey: async () => "",
    sites: { forget: async () => {} },
    timing: opts.timing ?? { idleMs: 60_000, maxMs: 300_000 },
    background: (p) => void bgJobs.push(Promise.resolve(p)),
    log: (m) => void logs.push(m),
  };

  const history = new History({
    deps,
    opened: opts.opened,
    room: async () => opts.opened(),
    info: async () => opts.info(),
    updateInfo: async (fn) => {
      const prev = opts.info();
      const next = fn(prev);
      updateInfoSameRef.push(next === prev);
      opts.setInfo(next);
      return next;
    },
    activity: () => {},
    write: (put: Record<string, FileData>, remove: string[]) => {
      writeCalls.push({ put: Object.keys(put).sort(), remove: [...remove].sort() });
      return Effect.sync(() => {
        const refused: { path: string; why: string }[] = [];
        for (const [p, data] of Object.entries(put)) {
          if (opts.refuseWrite) {
            refused.push({ path: p, why: "denied" });
            continue;
          }
          opts.fileMap.set(p, typeof data === "string" ? enc(data) : (data as Uint8Array));
        }
        for (const p of remove) opts.fileMap.delete(p);
        return { refused };
      });
    },
    working: opts.working ?? (() => false),
    tell: (m) => {
      told.push(m);
      if ((m as { type?: string })?.type === "versions") {
        const cb = onTell;
        onTell = null;
        cb?.();
      }
    },
  });

  const waitForVersions = (ms = 500) =>
    new Promise<boolean>((resolve) => {
      let done = false;
      const timer = later(ms, () => {
        if (!done) {
          done = true;
          onTell = null;
          resolve(false);
        }
      });
      onTell = () => {
        if (!done) {
          done = true;
          stop(timer);
          resolve(true);
        }
      };
    });

  return {
    history,
    told,
    logs,
    writeCalls,
    updateInfoSameRef,
    waitForVersions,
    drainBg: async () => {
      while (bgJobs.length) await Promise.all(bgJobs.splice(0));
    },
  };
}

export async function checkHistoryBoundaries(): Promise<void> {
  // 1. Fresh History starts clean (dirty === false), grantIds flow through noteEdit -> cutSoon, as.grantIds, restore(by.grant),
  //    v2 description is null before background describe runs, markUncut returns identical ref on no-op / null info!
  {
    const fileMap = new Map<string, Uint8Array>([
      ["index.html", enc("<h1>v1</h1>")],
      ["extra.html", enc("e1")],
    ]);
    const folderSet = new Set<string>();
    let info: DocumentInfo | null = { id: "doc1", owner: "ada", index: "index.html", created: 1 };
    let isOpened = true;
    // What each cut told the room a version holds (its files' hashes): the room hands out those hashes for its texts.
    const stored: Record<string, string>[] = [];
    const openedObj: HistoryOpen = {
      current: async () => new Map(fileMap),
      forVersion: async () => ({ files: new Map(fileMap), stored: (files) => void stored.push(files) }),
      folders: () => [...folderSet].sort(),
      isFolder: (p) => folderSet.has(p) || [...fileMap.keys()].some((k) => k.startsWith(`${p}/`)),
      removeFolder: (p) =>
        Effect.sync(() => {
          folderSet.delete(p);
          for (const d of [...folderSet]) if (d.startsWith(`${p}/`)) folderSet.delete(d);
          for (const k of [...fileMap.keys()]) if (k.startsWith(`${p}/`)) fileMap.delete(k);
        }),
      makeFolder: (p) => Effect.sync(() => void folderSet.add(p)),
      ids: () => ({}),
      place: () => Effect.void,
      settle: () => Effect.void,
    };

    const h = makeMiniHistory({
      fileMap,
      folderSet,
      info: () => info,
      setInfo: (next) => (info = next),
      opened: () => (isOpened ? openedObj : null),
    });

    try {
      check(!h.history.dirty, "fresh History starts clean (dirty === false)");

      // Missing doc error messages & null returns on version/versionFile/currentFiles with valid refs
      isOpened = false;
      const missRes = await Effect.runPromise(h.history.restore(1, { login: "ada" }));
      check(!missRes.ok && missRes.status === 404 && missRes.error === "There's no such document.", "missing doc restore error message");
      check((await Effect.runPromise(h.history.version(1))) === null, "closed version(1) returns null");
      check((await Effect.runPromise(h.history.versionFile(1, "index.html"))) === null, "closed versionFile(1) returns null");
      check((await Effect.runPromise(h.history.currentFiles())) === null, "closed currentFiles() returns null");

      isOpened = true;
      const v1 = (await h.history.cutSoon("first"))!;
      check(v1.n === 1 && v1.description === "First version", "v1 gets First version");
      check(stored.length === 1 && stored[0] === v1.files, "a cut tells the room the files of the version it cut");
      // Cut when already clean -> markUncut(false) sees !!info.uncut === false and returns exact same info ref!
      check(h.updateInfoSameRef.includes(true), "markUncut no-op returns exact same info ref");

      // noteEdit with grant -> v2 has grantIds AND initial description === null (before drainBg!)
      fileMap.set("index.html", enc("<h1>v2</h1>"));
      h.history.noteEdit("ada, via agent", "grant-a");
      h.history.noteEdit("ada, via agent", "grant-b");
      const v2 = (await h.history.cutSoon("idle"))!;
      check(v2.n === 2 && v2.description === null, "v2 description is null before background describe");
      check(v2.grantIds?.join(",") === "grant-a,grant-b", "noteEdit grants flow into cut version grantIds");
      check(stored.at(-1) === v2.files, "each cut tells the room the files of its own version");
      const told = stored.length;
      check(
        (await h.history.cutSoon("same")) === null && stored.length === told + 1 && stored.at(-1) === v2.files,
        "a cut that finds nothing new tells the room the latest version's files"
      );
      await h.drainBg();

      // cutSoon with explicit as.grantIds overrides takenGrants
      fileMap.set("index.html", enc("<h1>v3</h1>"));
      const v3 = (await h.history.cutSoon("custom", { authors: ["ada"], description: "Manual", grantIds: ["g-explicit"] }))!;
      check(v3.grantIds?.join(",") === "g-explicit" && v3.description === "Manual", "as.grantIds passed through");

      // Missing file restore error message lists sorted files joined by ", "
      const missFile = await Effect.runPromise(h.history.restore(1, { login: "ada" }, "nope.html"));
      check(!missFile.ok && missFile.error.includes("extra.html, index.html"), "missing path error joins files with ', '");

      // Single-file restore WITH by.grant attaches grantIds; WITHOUT by.grant omits grantIds
      fileMap.set("extra.html", enc("e2"));
      const sfGrant = await Effect.runPromise(h.history.restore(1, { login: "bo", grant: "g-sf" }, "extra.html"));
      check(sfGrant.ok && sfGrant.current.grantIds?.join(",") === "g-sf", "single-file restore with grant preserves grantIds");

      fileMap.set("extra.html", enc("e3"));
      const sfNoGrant = await Effect.runPromise(h.history.restore(1, { login: "bo" }, "extra.html"));
      check(sfNoGrant.ok && !("grantIds" in sfNoGrant.current), "single-file restore without grant omits grantIds");

      // Full restore with NO collisions and NO refusals: makes exactly 1 write call and 0 refusal logs!
      fileMap.set("index.html", enc("<h1>v4</h1>"));
      h.writeCalls.length = 0;
      h.logs.length = 0;
      const fullClean = await Effect.runPromise(h.history.restore(1, { login: "bo", grant: "g-full" }));
      check(fullClean.ok && fullClean.current.grantIds?.join(",") === "g-full", "full restore with grant preserves grantIds");
      check(h.writeCalls.length === 1, "full restore with no collisions skips colliding write pass");
      check(h.logs.filter((l) => !l.startsWith("  cut ")).length === 0, "full restore with no refusals emits 0 refusal logs");

      // Closed doc MUST return null for version(1), versionFile(1, ...), and currentFiles() even when v1 already exists in storage!
      isOpened = false;
      check((await Effect.runPromise(h.history.version(1))) === null, "closed doc version(1) returns null even when v1 stored");
      check(
        (await Effect.runPromise(h.history.versionFile(1, "index.html"))) === null,
        "closed doc versionFile(1) returns null even when v1 stored"
      );
      check((await Effect.runPromise(h.history.currentFiles())) === null, "closed doc currentFiles() returns null even when v1 stored");
      isOpened = true;

      // markUncut with null info returns null safely (does not throw)
      info = null;
      h.history.noteEdit("ada");
      await Promise.resolve();
      h.history.reset();
    } finally {
      h.history.reset();
    }
  }

  // 2. Full restore folder preservation (`keepFolder`), parent-folder vs exact-folder vs file-under-folder,
  //    existing folder skips `makeFolder`, colliding files (both file-under-p and folder-under-p), multi-refusal log `, `
  {
    const fileMap = new Map<string, Uint8Array>([
      ["index.html", enc("<h1>v1</h1>")],
      ["kept-by-file/a.html", enc("a")],
      ["coll-file/child.html", enc("c")],
    ]);
    const folderSet = new Set<string>(["kept-exact", "kept-parent/sub", "coll-dir/sub", "coll-exact"]);
    let info: DocumentInfo | null = { id: "doc1", owner: "ada", index: "index.html", created: 1 };
    const removedFolders: string[] = [];
    const madeFolders: string[] = [];
    const openedObj: HistoryOpen = {
      current: async () => new Map(fileMap),
      forVersion: async () => ({ files: new Map(fileMap), stored: () => {} }),
      folders: () => [...folderSet].sort(),
      isFolder: (p) => folderSet.has(p) || [...fileMap.keys()].some((k) => k.startsWith(`${p}/`)),
      removeFolder: (p) =>
        Effect.sync(() => {
          removedFolders.push(p);
          folderSet.delete(p);
          for (const d of [...folderSet]) if (d.startsWith(`${p}/`)) folderSet.delete(d);
          for (const k of [...fileMap.keys()]) if (k.startsWith(`${p}/`)) fileMap.delete(k);
        }),
      makeFolder: (p) =>
        Effect.sync(() => {
          madeFolders.push(p);
          folderSet.add(p);
        }),
      ids: () => ({}),
      place: () => Effect.void,
      settle: () => Effect.void,
    };

    const h = makeMiniHistory({
      fileMap,
      folderSet,
      info: () => info,
      setInfo: (next) => (info = next),
      opened: () => openedObj,
    });

    try {
      await h.history.cutSoon("v1");
      // Now mutate workspace:
      // - Keep folders `kept-by-file`, `kept-exact`, `kept-parent` present (MUST NOT be removed or re-made!)
      // - Add stale folder `drop-dir` (MUST be removed!)
      // - Replace `coll-file`, `coll-dir`, `coll-exact` with plain files (MUST be removed in colliding pass BEFORE write!)
      // - Remove `kept-parent/sub` so it needs makeFolder, while `kept-exact` stays so it SKIPS makeFolder!
      folderSet.clear();
      folderSet.add("kept-by-file");
      folderSet.add("kept-exact");
      folderSet.add("kept-parent");
      folderSet.add("drop-dir");
      fileMap.delete("coll-file/child.html");
      fileMap.set("coll-file", enc("blocking file for coll-file/child.html"));
      fileMap.set("coll-dir", enc("blocking file for coll-dir/sub"));
      fileMap.set("coll-exact", enc("blocking file for coll-exact"));
      fileMap.set("plain-extra.html", enc("normal removal"));
      h.history.noteEdit("ada");
      await h.history.cutSoon("v2");

      removedFolders.length = 0;
      madeFolders.length = 0;
      h.writeCalls.length = 0;
      const res = await Effect.runPromise(h.history.restore(1, { login: "ada" }));
      check(res.ok, "complex folder/collision restore succeeds");
      check(
        removedFolders.join(",") === "drop-dir",
        `only drop-dir should be removed (kept-by-file, kept-exact, kept-parent preserved), got: ${removedFolders.join(",")}`
      );
      check(!madeFolders.includes("kept-exact"), "already-existing folder kept-exact must NOT call makeFolder");
      check(
        madeFolders.includes("kept-parent/sub") && madeFolders.includes("coll-dir/sub") && madeFolders.includes("coll-exact"),
        "missing v1 folders created via makeFolder"
      );
      check(h.writeCalls.length === 2, "colliding files removed in first write pass before main restore write");
      check(
        h.writeCalls[0]!.remove.join(",") === "coll-dir,coll-exact,coll-file",
        `colliding pass removes file+nested-folder+exact-folder collisions, got: ${h.writeCalls[0]!.remove.join(",")}`
      );
      check(h.writeCalls[1]!.remove.join(",") === "plain-extra.html", "main write removes remaining non-colliding files");

      // Folder-free v3 (v.folders === undefined!) restored when workspace has a folder at a v3 file path AND a colliding file!
      folderSet.clear();
      fileMap.clear();
      fileMap.set("index.html", enc("v3-no-folders"));
      fileMap.set("dir-to-file", enc("plain-file-in-v3"));
      fileMap.set("sub/in.html", enc("under-sub"));
      const v3NoFolders = (await h.history.cutSoon("v3-no-folders"))!;
      check(!("folders" in v3NoFolders), "v3 has no folders property");
      fileMap.delete("dir-to-file");
      fileMap.delete("sub/in.html");
      folderSet.add("dir-to-file");
      folderSet.add("stale-dir");
      fileMap.set("sub", enc("colliding-with-sub/in.html"));
      h.history.noteEdit("ada");
      await h.history.cutSoon("v4");
      removedFolders.length = 0;
      const resNoFolders = await Effect.runPromise(h.history.restore(v3NoFolders.n, { login: "ada" }));
      check(
        resNoFolders.ok && removedFolders.includes("dir-to-file") && removedFolders.includes("stale-dir"),
        "restore without v.folders removes folder at file path and stale folders"
      );
    } finally {
      h.history.reset();
    }
  }

  // 3. Refused multi-file full restore joins refusal descriptions with ", "
  {
    const fileMap = new Map<string, Uint8Array>([
      ["index.html", enc("a")],
      ["b.html", enc("b")],
    ]);
    const folderSet = new Set<string>();
    let info: DocumentInfo | null = { id: "doc1", owner: "ada", index: "index.html", created: 1 };
    const openedObj: HistoryOpen = {
      current: async () => new Map(fileMap),
      forVersion: async () => ({ files: new Map(fileMap), stored: () => {} }),
      folders: () => [],
      isFolder: () => false,
      removeFolder: () => Effect.void,
      makeFolder: () => Effect.void,
      ids: () => ({}),
      place: () => Effect.void,
      settle: () => Effect.void,
    };
    const h = makeMiniHistory({
      fileMap,
      folderSet,
      info: () => info,
      setInfo: (next) => (info = next),
      opened: () => openedObj,
      refuseWrite: true,
    });
    try {
      await h.history.cutSoon("v1");
      const res = await Effect.runPromise(h.history.restore(1, { login: "ada" }));
      check(res.ok, "full restore logs refusals and returns ok");
      check(
        h.logs.some((l) => l.includes("b.html (denied), index.html (denied)")),
        "multi-file refusal log joins entries with ', '"
      );
    } finally {
      h.history.reset();
    }
  }

  // 4. Timers (`idleMs`, `maxMs`, `working()` deferral, `stop` on reset canceling idle, max, and re-armed idle)
  const makeTimerHarness = (timing: { idleMs: number; maxMs: number }, working?: () => boolean) => {
    const fileMap = new Map<string, Uint8Array>([["index.html", enc("v1")]]);
    const folderSet = new Set<string>();
    let info: DocumentInfo | null = { id: "doc1", owner: "ada", index: "index.html", created: 1 };
    const openedObj: HistoryOpen = {
      current: async () => new Map(fileMap),
      forVersion: async () => ({ files: new Map(fileMap), stored: () => {} }),
      folders: () => [],
      isFolder: () => false,
      removeFolder: () => Effect.void,
      makeFolder: () => Effect.void,
      ids: () => ({}),
      place: () => Effect.void,
      settle: () => Effect.void,
    };
    const h = makeMiniHistory({
      fileMap,
      folderSet,
      info: () => info,
      setInfo: (next) => (info = next),
      opened: () => openedObj,
      timing,
      working,
    });
    return { h, fileMap };
  };

  // 4a. Idle timer fires with working() deferral (idleMs=2, maxMs=60000 -> if swapped to maxMs, waitForVersions(400) fails!)
  {
    let workChecks = 0;
    const { h, fileMap } = makeTimerHarness({ idleMs: 2, maxMs: 60_000 }, () => ++workChecks <= 2);
    try {
      await h.history.cutSoon("v1");
      fileMap.set("index.html", enc("v2-idle"));
      const fired = h.waitForVersions(400);
      h.history.noteEdit("ada");
      check(await fired, "idle timer fires cutSoon within 400ms (uses idleMs, not maxMs)");
      check(workChecks >= 3, "idle timer defers via working() before cutting");
      check((await Effect.runPromise(h.history.versions.head)) === 2, "idle timer cut v2");
    } finally {
      h.history.reset();
      await h.drainBg();
    }
  }

  // 4b. Max burst timer fires when idleMs is large (idleMs=60000, maxMs=2 -> if swapped to idleMs, waitForVersions(400) fails!)
  {
    const { h, fileMap } = makeTimerHarness({ idleMs: 60_000, maxMs: 2 });
    try {
      await h.history.cutSoon("v1");
      fileMap.set("index.html", enc("v2-burst"));
      const fired = h.waitForVersions(400);
      h.history.noteEdit("ada");
      check(await fired, "max burst timer fires cutSoon within 400ms (uses maxMs, not idleMs)");
      check((await Effect.runPromise(h.history.versions.head)) === 2, "max burst timer cut v2");
    } finally {
      h.history.reset();
      await h.drainBg();
    }
  }

  // 4c. reset() stops idle timer, max timer, AND re-armed idle timer (kills stop/t.idle/t.max/t[f] mutants!)
  for (const cfg of [
    { name: "stop-idle", timing: { idleMs: 1, maxMs: 60_000 }, edits: 1 },
    { name: "stop-max", timing: { idleMs: 60_000, maxMs: 1 }, edits: 1 },
    { name: "stop-rearmed-idle", timing: { idleMs: 1, maxMs: 60_000 }, edits: 2 },
  ]) {
    const { h, fileMap } = makeTimerHarness(cfg.timing);
    try {
      await h.history.cutSoon("v1");
      fileMap.set("index.html", enc("v2-canceled"));
      for (let i = 0; i < cfg.edits; i++) h.history.noteEdit("ada");
      h.history.reset();
      const fired = await h.waitForVersions(15);
      check(!fired && (await Effect.runPromise(h.history.versions.head)) === 1, `${cfg.name}: reset() must cancel armed timer(s)`);
    } finally {
      h.history.reset();
    }
  }
}
