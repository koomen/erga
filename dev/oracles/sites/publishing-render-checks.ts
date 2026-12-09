// Deep boundary checks for server/sites/{snapshot,render,state,publishing}.ts,
// imported by dev/oracles/sites/sites-publishing-render.oracle.test.ts.

import { TOKEN_SLOT } from "../../../server/sites/llm-token.ts";
import { Publishing, type PublishingDeps } from "../../../server/sites/publishing.ts";
import { BAND, LIVE_FILES, renderSite, siteHeader, withBand, withControls, withLlm, withToken } from "../../../server/sites/render.ts";
import {
  decide,
  isLivePage,
  isServed,
  KEEP_MS,
  kept,
  type LivePage,
  type Served,
  settle,
  STALE_MAX_MS,
  tagOf,
} from "../../../server/sites/snapshot.ts";
import { FREE, type Site, statusOf, step } from "../../../server/sites/state.ts";
import { docRow } from "../../../tests/helpers/sites.ts";

const fail = (msg: string) => msg;

const samplePage = (gen: string, docId = "d1"): LivePage => ({
  gen,
  docId,
  address: `/ada/${docId}`,
  before: "<html><body>",
  after: "</body></html>",
  files: ["index.html"],
  site: { redirects: [] },
  at: 1_000,
  version: 1,
});

/** Covers server/sites/snapshot.ts: tagOf, isLivePage, isServed, decide, settle, kept exact boundaries. */
export function checkSnapshotBoundaries(): string | null {
  const p1 = samplePage("g1");
  const sOn: Served = { page: p1, bars: true };
  const sOff: Served = { page: p1, bars: false };
  if (!isLivePage(p1) || isLivePage({ gen: "g1" }) || !isServed(sOn) || isServed({ page: p1 })) return fail("isLivePage/isServed");
  if (tagOf(sOn) !== "g1:1" || tagOf(sOff) !== "g1:0") return fail("tagOf bars 1 vs 0");

  const now = 1_000_000;
  const freshCopy = { served: sOn, checked: now - 5_000 };
  const edgeCopy = { served: sOff, checked: now - 10_000 };
  const almostStale = { served: sOn, checked: now - (STALE_MAX_MS - 1) };
  const exactStale = { served: sOn, checked: now - STALE_MAX_MS };

  // decide() boundaries
  if (decide(freshCopy, edgeCopy, now, 0).do !== "ask") return fail("recheckMs=0 asks");
  if (decide(freshCopy, edgeCopy, now, -1).do !== "ask") return fail("recheckMs<0 asks");
  const dFresh = decide(freshCopy, edgeCopy, now, 10_000);
  if (dFresh.do !== "serve" || dFresh.copy !== freshCopy || dFresh.refresh !== false) return fail("fresh memo serves without refresh");
  const dExactRecheck = decide(edgeCopy, null, now, 10_000);
  if (dExactRecheck.do !== "serve" || dExactRecheck.refresh !== true) return fail("age===recheckMs refreshes");
  const dAlmost = decide(almostStale, null, now, 10_000);
  if (dAlmost.do !== "serve" || dAlmost.refresh !== true) return fail("age===STALE_MAX_MS-1 serves with refresh");
  if (decide(exactStale, undefined, now, 10_000).do !== "cache") return fail("stale memo + undefined cache -> cache");
  if (decide(exactStale, null, now, 10_000).do !== "ask") return fail("stale memo + null cache -> ask");
  const dFromCache = decide(exactStale, freshCopy, now, 10_000);
  if (dFromCache.do !== "serve" || dFromCache.copy !== freshCopy || dFromCache.refresh !== false)
    return fail("stale memo falls back to fresh cache");
  if (decide(null, undefined, now, 10_000).do !== "cache") return fail("null memo + undefined cache -> cache");
  if (decide(null, null, now, 10_000).do !== "ask") return fail("null memo + null cache -> ask");

  // settle() boundaries
  if (settle(sOn, null, now) !== null) return fail("settle null answer -> null");
  const sSame = settle(sOn, { same: true, tag: "g1:1" }, now);
  if (!sSame || sSame === "keep" || sSame.served !== sOn || sSame.checked !== now) return fail("settle matching same tag");
  if (settle(sOn, { same: true, tag: "g1:0" }, now) !== "keep") return fail("settle mismatched same tag -> keep");
  if (settle(null, { same: true, tag: "g1:1" }, now) !== "keep") return fail("settle same tag with null known -> keep");
  const sNew = settle(sOn, { same: false, served: sOff }, now);
  if (!sNew || sNew === "keep" || sNew.served !== sOff || sNew.checked !== now) return fail("settle valid new served");
  if (settle(sOn, { same: false, served: { bad: true } }, now) !== "keep") return fail("settle corrupt served -> keep");

  // kept() exact KEEP_MS boundary & previous null vs non-null
  const kNoPrev = kept(
    "g3",
    null,
    [
      { gen: "g1", at: now - (KEEP_MS - 1) },
      { gen: "g2", at: now - KEEP_MS },
    ],
    now
  );
  if (!kNoPrev.keep.has("g3") || !kNoPrev.keep.has("g1") || kNoPrev.keep.has("g2") || kNoPrev.retired.length !== 1)
    return fail("kept exact KEEP_MS boundary & null previous");
  const kWithPrev = kept("g4", "g3", kNoPrev.retired, now);
  if (!kWithPrev.keep.has("g4") || !kWithPrev.keep.has("g3") || !kWithPrev.keep.has("g1") || kWithPrev.retired.length !== 2)
    return fail("kept retains previous gen");

  return null;
}

/** Covers server/sites/render.ts edge cases beyond sites.render scenarios. */
export async function checkRenderBoundaries(): Promise<string | null> {
  const files: Record<string, string | Uint8Array> = {
    "index.html": "",
    "style.css": "body{}",
    "img/hero.png": new Uint8Array([1]),
    "sub/pic.png": new Uint8Array([2]),
  };
  const r = await renderSite({
    index: "index.html",
    files: {
      ...files,
      "index.html":
        `<!doctype html><html><head><title>One</title><title>Two</title>` +
        `<meta property="og:image" content="img/hero.png"><meta name="twitter:image" content="img/hero.png">` +
        `<style>/*&amp;*/.bg{background:url(img/hero.png)}</style></head>` +
        `<body><svg><image href="img/hero.png"/><use xlink:href="img/hero.png"/></svg>` +
        `<div style="background:url('img/hero.png')"></div>` +
        `<img src="style.css"><img src=""><img src="#style.css"><img src="/style.css"><img src="https://x.example/style.css"></body></html>`,
    },
    gen: "g9",
    title: "Doc Title",
    doc: "abcd1234",
    address: "/ada/doc",
  });
  const all = r.before + r.after;
  const titleCount = (all.match(/<title>/g) ?? []).length;
  if (
    titleCount !== 2 ||
    !all.includes("<title>One</title><title>Two</title>") ||
    !all.includes(`property="og:image" content="${LIVE_FILES}g9/img/hero.png"`) ||
    !all.includes(`name="twitter:image" content="${LIVE_FILES}g9/img/hero.png"`) ||
    !all.includes(`xlink:href="${LIVE_FILES}g9/img/hero.png"`) ||
    !all.includes(`style="background:url('${LIVE_FILES}g9/img/hero.png')"`) ||
    !all.includes(`url(${LIVE_FILES}g9/img/hero.png)`) ||
    !all.includes(`src="${LIVE_FILES}g9/style.css"`) ||
    !all.includes(`src=""`) ||
    !all.includes(`src="#style.css"`) ||
    !all.includes(`src="/style.css"`) ||
    !all.includes(`src="https://x.example/style.css"`)
  )
    return fail("renderSite og/twitter/xlink/inline-style/multichunk-style/title-dedup");

  // No <head> AND no <body>, with <title>: bodyAt < 0 -> titled=true, must NOT add second <title>
  const rNoBodyTitled = await renderSite({
    index: "index.html",
    files: { ...files, "index.html": `<!doctype html><title>Solo</title><p>Hi</p>` },
    gen: "g9",
    title: "Fallback",
    doc: "abcd1234",
    address: "/ada/doc",
  });
  if ((rNoBodyTitled.before.match(/<title>/g) ?? []).length !== 1 || rNoBodyTitled.after !== "")
    return fail("no-head no-body titled keeps single title");

  // </html> at index 0 & </body> at index 0 boundaries
  const rAtZeroHtml = await renderSite({
    index: "index.html",
    files: { ...files, "index.html": `</html>` },
    gen: "g9",
    title: "T",
    doc: "abcd1234",
    address: "/ada/doc",
  });
  if (rAtZeroHtml.after !== "</html>") return fail("</html> split boundary");

  // withLlm exact head insertion position + default base="" & page="index.html"
  const llm = withLlm(`<html><head><title>X</title></head><body></body></html>`, "d1", "t1", "/ada/x");
  if (!llm.startsWith("<html><head><script>") || !llm.includes('"index.html"')) return fail("withLlm head insertion & default page");
  // withControls inserts BEFORE </body>
  const ctrl = withControls(`<html><head></head><body><p>A</p></body></html>`, "<HDR/>");
  if (!ctrl.includes("<p>A</p><HDR/></body>") || !ctrl.includes(BAND)) return fail("withControls inserts before </body>");
  if (!withControls(`</body>`, "<HDR/>").startsWith("<style>")) return fail("withControls </body> at index 0");

  // siteHeader with signed-in account: uses session, excludes tree/full, includes site-controls & bars styles and font
  const hdr = siteHeader({
    clone: "/new",
    edit: "/ada/x?edit",
    account: {
      login: "ada",
      name: "Ada",
      admin: true,
      feedback: true,
      session: { user: "ada", name: "Ada", admin: true, view: false, agent: null } as any,
    },
    here: "/p",
    doc: "d1",
  });
  if (
    !hdr.includes('<erga-controls data-doc="d1">') ||
    !hdr.includes('<template shadowrootmode="open">') ||
    !hdr.includes('<div class="band"></div>') ||
    !hdr.includes('aria-pressed="false"') ||
    !hdr.includes("Ada") ||
    hdr.includes('aria-label="Full screen"') ||
    hdr.includes('aria-label="Files"')
  )
    return fail("siteHeader signed-in account & controls structure");

  // withToken & withBand
  if (withBand("/*erga:band*/") === "/*erga:band*/" || !withToken(JSON.stringify(TOKEN_SLOT), "x").includes('"x"'))
    return fail("withBand/withToken");

  return null;
}

/** Covers 100% of server/sites/state.ts transitions & server/sites/publishing.ts edge cases (again, >64 files, >128 prune, post-LIVE epoch race, notify/drop errors). */
export async function checkStateAndPublishingBoundaries(): Promise<string | null> {
  const live1 = { doc: "d1", version: 1, at: 100 };
  const live2 = { doc: "d2", version: 2, at: 200 };

  // 1. state.ts: load shapes, published->linked mismatch, publishing running reset, statusOf, exact fx.tell/fx.alarm/epoch+1/running
  const lCorruptLive = step(FREE, { type: "load", stored: { bad: 1 }, live: live1 });
  if (
    lCorruptLive.s.state !== "published" ||
    lCorruptLive.s.bars !== true ||
    lCorruptLive.s.linked !== null ||
    statusOf(lCorruptLive.s).error !== null
  )
    return fail("load corrupt stored with live -> published");
  const lCorruptNone = step(FREE, { type: "load", stored: { bad: 1 }, live: null });
  if (lCorruptNone.s.state !== "free" || statusOf(lCorruptNone.s).doc !== null || statusOf(lCorruptNone.s).error !== null)
    return fail("load corrupt stored without live -> free");
  const linkFree = step(FREE, { type: "link", doc: "d1", bars: true, by: "a", at: 1 });
  if (linkFree.s.epoch !== 1 || linkFree.fx.alarm !== "delete" || JSON.stringify(linkFree.fx.tell) !== JSON.stringify(["d1"]))
    return fail("link from free bumps epoch +1, deletes alarm, tells [d1]");
  const linkSameBars = step(linkFree.s, { type: "link", doc: "d1", bars: true, by: "a", at: 2 });
  if (linkSameBars.s !== linkFree.s || Object.keys(linkSameBars.fx).length !== 0) return fail("link same bars is no-op");
  const linkFlipBars = step(linkFree.s, { type: "link", doc: "d1", bars: false, by: "a", at: 2 });
  if (linkFlipBars.s.state === "free" || linkFlipBars.s.bars !== false || JSON.stringify(linkFlipBars.fx.tell) !== JSON.stringify(["d1"]))
    return fail("link flip bars tells [d1]");
  const repD2 = step(linkFree.s, { type: "replace", doc: "d2", bars: true, by: "b", at: 3 });
  if (repD2.s.epoch !== 2 || repD2.fx.alarm !== "delete" || JSON.stringify(repD2.fx.tell) !== JSON.stringify(["d1", "d2"]))
    return fail("replace tells [old, new], bumps epoch +1, deletes alarm");
  const pubStart = step(repD2.s, { type: "publish", doc: "d2", by: "b" });
  if (
    pubStart.s.state !== "publishing" ||
    pubStart.s.again !== false ||
    pubStart.fx.alarm !== "set" ||
    JSON.stringify(pubStart.fx.tell) !== JSON.stringify(["d2"])
  )
    return fail("publish from linked sets again=false, alarm=set, tell=[d2]");
  const alarmStart = step(pubStart.s, { type: "alarm" });
  if (alarmStart.s.running !== true || alarmStart.fx.run?.epoch !== 2 || JSON.stringify(alarmStart.fx.tell) !== JSON.stringify(["d2"]))
    return fail("alarm sets running=true & tell=[d2]");
  const unlinkD2 = step(repD2.s, { type: "unlink", doc: "d2" });
  if (
    unlinkD2.s.state !== "free" ||
    unlinkD2.s.epoch !== 3 ||
    unlinkD2.fx.alarm !== "delete" ||
    JSON.stringify(unlinkD2.fx.tell) !== JSON.stringify(["d2"])
  )
    return fail("unlink bumps epoch +1, deletes alarm, tells [d2]");
  const pubD1: Site = {
    state: "published",
    doc: "d1",
    bars: false,
    linked: { at: 1, by: "a" },
    by: "a",
    live: live1,
    epoch: 3,
    running: true,
  };
  const lMismatch = step(pubD1, { type: "load", stored: pubD1, live: live2 });
  if (lMismatch.s.state !== "linked" || lMismatch.s.running !== false || lMismatch.s.live?.doc !== "d2")
    return fail("load published with different live doc demotes to linked");
  const pubing: Site = {
    state: "publishing",
    again: true,
    doc: "d1",
    bars: true,
    linked: { at: 1, by: "a" },
    by: "a",
    live: null,
    epoch: 2,
    running: true,
  };
  const lPubing = step(pubing, { type: "load", stored: pubing, live: null });
  if (lPubing.s.state !== "publishing" || lPubing.s.running !== false || lPubing.s.again !== false || lPubing.fx.alarm !== "set")
    return fail("load publishing resets running/again & sets alarm");

  // publish while publishing (running=true -> again=true vs running=false -> again=false); alarm while running -> none; ready/fail with again=true or epoch mismatch -> chains run; stale ready/fail when not publishing -> clears running!
  const pAgain = step(pubing, { type: "publish", doc: "d1", by: "b" });
  if (
    pAgain.s.state !== "publishing" ||
    pAgain.s.again !== true ||
    pAgain.s.by !== "b" ||
    JSON.stringify(pAgain.fx.tell) !== JSON.stringify(["d1"])
  )
    return fail("publish while running sets again=true & tell");
  const pNotRunning = step({ ...pubing, running: false }, { type: "publish", doc: "d1", by: "c" });
  if (pNotRunning.s.state !== "publishing" || pNotRunning.s.again !== false || pNotRunning.s.by !== "c")
    return fail("publish while not running keeps again=false");
  if (step(pubing, { type: "alarm" }).s !== pubing) return fail("alarm while running is no-op");
  const rChain = step(pubing, { type: "ready", epoch: 2, live: live1 });
  if (
    rChain.s.state !== "publishing" ||
    rChain.s.running !== true ||
    rChain.s.again !== false ||
    rChain.fx.run?.epoch !== 2 ||
    JSON.stringify(rChain.fx.tell) !== JSON.stringify(["d1"])
  )
    return fail("ready with again=true chains run with running=true & tell");
  const fEpochDiff = step({ ...pubing, again: false }, { type: "fail", epoch: 1, error: "old" });
  if (fEpochDiff.fx.run?.epoch !== 2) return fail("fail with stale epoch while publishing chains run");
  const staleWhenFree = step({ ...FREE, epoch: 5, running: true }, { type: "ready", epoch: 4, live: live1 });
  if (staleWhenFree.s.state !== "free" || staleWhenFree.s.running !== false) return fail("stale ready when free clears running");
  const staleSameEpochNotPub = step({ ...pubD1, running: true }, { type: "ready", epoch: 3, live: live1 });
  if (
    staleSameEpochNotPub.s.state !== "published" ||
    staleSameEpochNotPub.s.running !== false ||
    Object.keys(staleSameEpochNotPub.fx).length !== 0
  )
    return fail("ready when not publishing clears running without tell");
  const failedRes = step({ ...pubing, again: false }, { type: "fail", epoch: 2, error: "boom" });
  if (
    failedRes.s.state !== "failed" ||
    statusOf(failedRes.s).error !== "boom" ||
    JSON.stringify(failedRes.fx.tell) !== JSON.stringify(["d1"])
  )
    return fail("fail sets error in statusOf & tells [d1]");
  // forget unrelated doc is no-op; forget replaced live doc drops live without unlinking new doc
  const replaced: Site = {
    state: "linked",
    doc: "d2",
    bars: true,
    linked: { at: 2, by: "a" },
    by: null,
    live: live1,
    epoch: 4,
    running: false,
  };
  if (step(replaced, { type: "forget", doc: "d3" }).s !== replaced) return fail("forget unrelated doc is no-op");
  const fgOld = step(replaced, { type: "forget", doc: "d1" });
  if (fgOld.s.state !== "linked" || fgOld.s.doc !== "d2" || fgOld.s.live !== null || !fgOld.fx.drop)
    return fail("forget replaced live doc drops live only");

  // 2. publishing.ts: exact 64-file batch & 128-key prune bounds (no empty put/delete), binary files & _redirects, retired chain across 3 publishes, clean load logs nothing, no-op skips put(STATE), alarm.delete count, Error.message exact, pre-store post-LIVE race, rollback on put(STATE) fail when !fx.drop!
  const store = new Map<string, unknown>();
  const logs: string[] = [];
  const doc1 = docRow("d1", "Home", "ada", "home");
  const doc2 = docRow("d2", "Blog", "ada", "blog");
  let failNotify = true;
  let failPutOnKey: string | null = null;
  let onLivePutBeforeWrite: (() => Promise<void>) | null = null;
  let onLivePutAfterWrite: (() => Promise<void>) | null = null;
  let mode: "many" | "noDoc" | "noCur" | "throwStr" | "normal" = "many";
  let alarmDeletes = 0;
  let statePuts = 0;
  let emptyBatchCalls = 0;

  // Exactly 64 files (index.html + _redirects binary + bin.dat binary + 61 text) & 128 ancient keys to catch i <= length mutants!
  const manyFiles: Record<string, string | Uint8Array> = {
    "index.html": new TextEncoder().encode("<!doctype html><h1>Many</h1>"),
    _redirects: new TextEncoder().encode("/old /new 301"),
    "bin.dat": new Uint8Array([1, 2, 3]),
  };
  for (let i = 0; i < 61; i++) manyFiles[`f${i}.txt`] = `v${i}`;
  for (let i = 0; i < 128; i++) store.set(`f:ancient:old${i}.txt`, new Uint8Array([1]));

  const deps: PublishingDeps = {
    storage: {
      async get<T>(k: string) {
        return store.get(k) as T | undefined;
      },
      async put(k: string | Record<string, unknown>, v?: unknown) {
        if (typeof k === "string") {
          if (k === "state") statePuts++;
          if (failPutOnKey && k === failPutOnKey) throw new Error("state put fail");
          store.set(k, v);
        } else {
          if (Object.keys(k).length === 0) emptyBatchCalls++;
          if ("live" in k && onLivePutBeforeWrite) {
            const fn = onLivePutBeforeWrite;
            onLivePutBeforeWrite = null;
            await fn();
          }
          for (const [kk, vv] of Object.entries(k)) store.set(kk, vv);
          if ("live" in k && onLivePutAfterWrite) {
            const fn = onLivePutAfterWrite;
            onLivePutAfterWrite = null;
            await fn();
          }
        }
      },
      async delete(k: string | string[]) {
        if (Array.isArray(k) && k.length === 0) emptyBatchCalls++;
        for (const kk of Array.isArray(k) ? k : [k]) store.delete(kk);
      },
      async list(pfx: string) {
        return [...store.keys()].filter((k) => k.startsWith(pfx));
      },
    },
    alarm: {
      set: async () => {},
      delete: async () => {
        alarmDeletes++;
      },
    },
    document: async (id) => {
      if (mode === "noDoc") return null;
      if (mode === "throwStr") throw "plain-string-error";
      return id === "d1" ? doc1 : doc2;
    },
    current: async () => {
      if (mode === "noCur") return null;
      return mode === "many"
        ? { index: "index.html", files: manyFiles, version: 1 }
        : { index: "index.html", files: { "index.html": "<!doctype html><h1>V2</h1>" }, version: 2 };
    },
    notify: async () => {
      if (failNotify) throw new Error("notify boom");
    },
    mimeOf: (p) => (p.endsWith(".html") ? "text/html" : "text/plain"),
    log: (l) => logs.push(l),
  };

  const pub = new Publishing(deps);
  await pub.load();
  if (logs.length !== 0) return fail("clean load must not log warning");
  // Rollback when put(STATE) fails on link() (with !fx.drop && this.live === null)
  failPutOnKey = "state";
  let linkFailed = false;
  try {
    await pub.link({ doc: "d1", bars: true, replace: false, by: "ada" });
  } catch {
    linkFailed = true;
  }
  failPutOnKey = null;
  if (!linkFailed || (await pub.status()).state !== "free") return fail("link put(STATE) fail rolls back to free");

  const alarmDel0 = alarmDeletes;
  await pub.link({ doc: "d1", bars: true, replace: false, by: "ada" });
  if (alarmDeletes !== alarmDel0 + 1) return fail("link deletes prior alarm");
  const putsBeforeNoop = statePuts;
  await pub.link({ doc: "d1", bars: true, replace: false, by: "ada" });
  if (statePuts !== putsBeforeNoop) return fail("no-op link must not write state");

  await pub.publish("d1", "ada");
  await pub.alarm();
  failNotify = false;
  const stMany = await pub.status();
  const ansMany = await pub.served(null);
  const servedMany = ansMany && !ansMany.same ? (ansMany.served as Served) : null;
  const binFile = servedMany ? await pub.file(servedMany.page.gen, "bin.dat") : null;
  if (
    stMany.state !== "published" ||
    !servedMany ||
    servedMany.page.site.redirects.length !== 1 ||
    !binFile ||
    binFile.bytes.length !== 3 ||
    binFile.bytes[2] !== 3 ||
    emptyBatchCalls !== 0 ||
    [...store.keys()].some((k) => k.startsWith("f:ancient:")) ||
    (await pub.file(servedMany.page.gen, "f60.txt")) === null ||
    !logs.some((l) => l.includes("notify boom"))
  )
    return fail("64-entry put, 128-key prune, binary files/_redirects & notify catch");

  // Publish twice more -> retired list keeps previous TWO generations!
  mode = "normal";
  await pub.publish("d1", "ada");
  await pub.alarm();
  await pub.publish("d1", "ada");
  await pub.alarm();
  const retiredList = (store.get("retired") as { gen: string }[] | undefined) ?? [];
  if (retiredList.length !== 2) return fail(`retired chain length=${retiredList.length} expected=2`);

  // Missing doc, missing current (exact Error.message without "Error: " prefix), and non-Error throw
  for (const m of ["noDoc", "noCur", "throwStr"] as const) {
    mode = m;
    await pub.publish("d1", "ada");
    await pub.alarm();
    const sf = await pub.status();
    const wantErr = m === "throwStr" ? "plain-string-error" : "The document has no files.";
    if (sf.state !== "failed" || sf.error !== wantErr) return fail(`publish failure mode ${m}: ${sf.error}`);
  }
  mode = "normal";

  // Post-LIVE epoch change WITH existing live snapshot -> restores prior live & removes aborted gen files!
  const prevGen = ((await pub.served(null)) as { same: false; served: Served }).served.page.gen;
  await pub.publish("d1", "ada");
  onLivePutAfterWrite = async () => {
    await pub.link({ doc: "d2", bars: false, replace: true, by: "bo" });
  };
  await pub.alarm();
  const afterPostLiveReplace = await pub.served(null);
  if (
    !afterPostLiveReplace ||
    afterPostLiveReplace.same ||
    (afterPostLiveReplace.served as Served).page.gen !== prevGen ||
    (store.get("live") as LivePage | undefined)?.gen !== prevGen
  )
    return fail("post-LIVE replace race must restore prior live snapshot");

  // Post-LIVE epoch change WITHOUT existing live snapshot (unlink races BEFORE put writes LIVE!) -> line 229 deletes LIVE & RETIRED!
  await pub.unlink("d2");
  await pub.link({ doc: "d1", bars: true, replace: false, by: "ada" });
  await pub.publish("d1", "ada");
  onLivePutBeforeWrite = async () => {
    await pub.unlink("d1");
  };
  await pub.alarm();
  if ((await pub.served(null)) !== null || store.has("live") || store.has("retired"))
    return fail("post-LIVE unlink race with null prior live must delete LIVE & RETIRED");

  // drop() succeeds (this.live becomes null), then put(STATE) fails -> in-memory stays free (does NOT roll back to published with null live!)
  await pub.link({ doc: "d1", bars: true, replace: false, by: "ada" });
  await pub.publish("d1", "ada");
  await pub.alarm();
  failPutOnKey = "state";
  let unlinkErr = false;
  try {
    await pub.unlink("d1");
  } catch {
    unlinkErr = true;
  }
  failPutOnKey = null;
  if (!unlinkErr || (await pub.status()).state !== "free" || (await pub.served(null)) !== null)
    return fail("put(STATE) failure after drop() must keep free state");

  return null;
}
