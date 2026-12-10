// Scripted histories of the law `client.viewer-frames-protocol` (viewer-frames-protocol.ts), each with the facts it
// must show: HISTORIES runs one and gives what it saw, EXPECTED says what that must be (the law's model).
//   - requestsAndBodies: who may speak to the viewer, what each of the page's requests asks of the app, which headers
//     of an answer reach the page, how a body goes back (whole, in chunks, cancelled), and what a failed page does to
//     the frame's load.
//   - documentCopy: the person's copy of the document's files (DOC_FILES_CACHE): what unlocks it, which requests it
//     answers, which answers go into it, and what clears it.
//   - loadsAndSwaps: the frame through a first load that fails, loads again under the page in view, pages that
//     settle a load, an old page that never spoke, and the focus crossing.

import viewerFrames from "../../../client/inline/viewer-frames.ts";
import { DOC_FILES_CACHE, docFileCacheKey, KEPT_AT, SIGNED_OUT, VER_HEADER } from "../../../shared/offline.ts";
import {
  APP,
  asLine,
  type FakeEl,
  fakeFetch,
  fakeStorage,
  fakeTimers,
  type Gate,
  gate,
  kinds,
  makeFakeDom,
  openPortFor,
  PAGES,
  pagePort,
  text,
  until,
} from "./viewer-frames-harness.ts";

type Facts = Record<string, unknown>;

const METAS = { "erga-doc": "doc1", "erga-pages": `${PAGES}/ada/notes/`, "erga-page": "index.html" };
const DIR = "/ada/notes/";
const INDEX = `${PAGES}${DIR}index.html`;
const file = (name: string, more: Record<string, unknown> = {}) => ({ method: "GET", path: DIR + name, ...more });
const page = (name: string, more: Record<string, unknown> = {}) => file(name, { navigate: true, ...more });
const KIB = 1024;

// What the app is asked, as asLine writes it.
const FILES = "/d/doc1/files/";
const PLAIN = "cache=no-cache credentials=same-origin";
const PF = "x-erga-parent-fetch=1";
const AS_PAGE = `x-erga-page=1 ${PF}`;
const WITH_VER = "x-erga-ver=1";

async function requestsAndBodies(): Promise<Facts> {
  const facts: Facts = {};

  // A tab with no document id starts no fetch of its own.
  const bare = makeFakeDom({ metas: { "erga-pages": `${PAGES}${DIR}` } });
  try {
    const net = fakeFetch(bare, () => undefined);
    viewerFrames(PAGES);
    bare.win.ergaFrames.boot(INDEX);
    facts.prefetchWithoutDocument = net.asked.length;
  } finally {
    bare.restore();
  }

  // A tab with no frame: nothing to load, nobody to hear or to tell.
  const empty = makeFakeDom({ metas: METAS });
  try {
    const net = fakeFetch(empty, () => undefined);
    empty.initialFrame.remove();
    viewerFrames(PAGES);
    const api = empty.win.ergaFrames;
    api.boot(INDEX);
    facts.withoutFrame = {
      fetches: net.asked.length,
      from: api.from({ origin: PAGES, source: {} }),
      sent: api.send({ type: "x" }),
      scale: api.scale(),
    };
  } finally {
    empty.restore();
  }

  // The tab shows one of the document's inner pages: its own address is not where the document's files are.
  const dom = makeFakeDom({ metas: { ...METAS, "erga-page": "guide.html" }, path: "/ada/notes/guide" });
  const ports: MessagePort[] = [];
  try {
    const timers = fakeTimers(dom);
    const gates = new Map<string, Gate>();
    const net = fakeFetch(dom, (name, asked) => {
      if (name == "all.txt")
        return new Response("hello", {
          status: 200,
          headers: {
            "content-type": "text/plain",
            "content-range": "bytes 0-4/5",
            "accept-ranges": "bytes",
            "content-length": "5",
            "content-disposition": "inline",
            etag: '"e1"',
            "last-modified": "Thu, 01 Jan 2026 00:00:00 GMT",
            "cache-control": "no-cache",
            "referrer-policy": "no-referrer",
            "x-content-type-options": "nosniff",
            "x-erga-frame-csp": "sandbox allow-scripts",
            "x-erga-ver": "v1",
            "x-secret": "nope",
            vary: "Cookie",
          },
        });
      if (name == "bare.txt") return new Response("hello", { status: 200, headers: { "content-type": "text/plain" } });
      const whole = (chunks: Uint8Array[]) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              for (const chunk of chunks) c.enqueue(chunk);
              c.close();
            },
          }),
          { status: 200 }
        );
      if (name == "prefix.bin") return whole([new Uint8Array(new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90]).buffer, 0, 4)]);
      if (name == "limit.bin") return whole([new Uint8Array(256 * KIB)]);
      if (name == "over.bin") return whole([new Uint8Array(256 * KIB), new Uint8Array(1)]);
      if (name.startsWith("fed-") || name.startsWith("wired-")) {
        const g = gate(asked, name.startsWith("wired-"), { "content-type": "application/octet-stream" });
        gates.set(name, g);
        return g.response;
      }
      if (name.startsWith("pending.")) {
        gates.set(name, gate(asked, false));
        return new Promise<Response>((_, refuse) =>
          asked.init?.signal?.addEventListener("abort", () => refuse(new DOMException("Aborted", "AbortError")))
        );
      }
      if (name.startsWith("500.")) return new Response("boom", { status: 500 });
      if (name.startsWith("down.")) throw new Error("network down");
      return undefined;
    });
    viewerFrames(PAGES);
    const api = dom.win.ergaFrames;
    const frame = dom.initialFrame;
    const noted: string[] = [];
    api.pfWatch((item: { url: string; page: boolean }, uncontrolled?: boolean) =>
      noted.push(`${item.page ? "page" : "file"} ${item.url.replace(APP, "")}${uncontrolled ? " uncontrolled" : ""}`)
    );

    // 1. Who may speak. A hello that is not the frame's, from the pages origin or not, leaves the frame unspoken; only
    // the frame's own `erga-pf-ready` gets a port.
    dom.emitWin("message", { origin: "https://evil.example", source: frame.contentWindow, data: { type: "erga-hello" } });
    const afterOtherOrigin = api.send({ type: "x" });
    dom.emitWin("message", { origin: PAGES, source: {}, data: { type: "erga-hello" } });
    const afterOtherWindow = api.send({ type: "x" });
    dom.emitWin("message", { origin: PAGES, source: null, data: { type: "erga-pf-ready" } });
    dom.say(frame, { type: "erga-pf-other" });
    facts.strangers = {
      sentAfterOtherOrigin: afterOtherOrigin,
      sentAfterOtherWindow: afterOtherWindow,
      fromOtherWindow: api.from({ origin: PAGES, source: {} }),
      portsGiven: frame.posted.filter((p) => p.msg?.type == "erga-pf-port").length,
    };

    const port = pagePort(openPortFor(dom, frame));
    ports.push(port.port);
    /** One request of the page: the fetch that the viewer made for it, as a line. */
    const lineOf = async (msg: Record<string, unknown>) => {
      const n = net.asked.length;
      await port.ask(msg);
      return asLine(net.asked[n]);
    };

    // A message on the port that is no request (nothing, an id that is no number, a pull or a cancel for no stream)
    // is passed over, and the port serves on.
    port.post(null);
    port.post({ type: "erga-pf-fetch", id: "7", method: "GET", path: `${DIR}z.css` });
    port.post({ type: "erga-pf-pull", id: 99 });
    port.post({ type: "erga-pf-cancel", id: 99 });
    await port.sync();
    facts.notRequests = { answered: port.got.filter((m) => m?.id === "7").length, fetches: net.asked.length };

    // 2. What each request asks of the app.
    facts.requests = {
      file: await lineOf(file("a.css")),
      page: await lineOf(page("p1.html")),
      pageByHeader: await lineOf(file("p2.html", { pageHeader: true })),
      pageWithQuery: await lineOf(page("p3.html", { search: "?x=1" })),
      pageLoadedAgain: await lineOf(page("p4.html", { search: "?x=1&erga-v=3" })),
      fileWithVersionQuery: await lineOf(file("b.css", { search: "?erga-v=3" })),
      headOfPage: await lineOf(page("p5.html", { method: "HEAD" })),
      rangeOfPage: await lineOf(page("p6.html", { range: "bytes=0-3" })),
      rangeThatIsNoText: await lineOf(file("c.css", { range: 7 })),
      fileFresh: await lineOf(file("d.css", { bypass: true })),
      pageFresh: await lineOf(page("p7.html", { bypass: true })),
      freshThatIsNotTrue: await lineOf(file("e.css", { bypass: "yes" })),
      appScript: await lineOf({ method: "GET", path: "/_erga/app.js", navigate: true, bypass: true }),
      appStyle: await lineOf({ method: "GET", path: "/erga/erga.css" }),
    };
    // The watchers hear of each GET without a range, once, as a page or as a file.
    facts.noted = [...noted];
    facts.fetchedList = api.pfFetched.length;

    // 3. The first page's fetch starts with the frame (boot), and is the answer to the frame's own request for that
    // page, once: not to an app script's, not to the same file's as a file.
    api.boot(INDEX);
    const first = net.asked.at(-1)!;
    facts.prefetch = asLine(first);
    await port.ask({ method: "GET", path: "/_erga/boot.js" });
    await port.ask(file("index.html"));
    const beforeUse = net.asked.length;
    const stillOn = first.init?.signal?.aborted === false;
    const used = await port.ask(page("index.html"));
    facts.prefetchUsed = {
      stillOn,
      fetches: net.asked.length - beforeUse,
      body: text(used?.body),
      again: await lineOf(page("index.html")),
    };
    // A request that the prefetch cannot answer ends it, and makes its own fetch.
    const dropped = async (msg: Record<string, unknown>) => {
      api.boot(INDEX);
      const pre = net.asked.at(-1)!;
      const line = await lineOf(msg);
      return `${pre.init?.signal?.aborted ? "dropped" : "kept"}; ${line}`;
    };
    facts.prefetchNotUsed = {
      head: await dropped(page("index.html", { method: "HEAD" })),
      range: await dropped(page("index.html", { range: "bytes=0-3" })),
      loadedAgain: await dropped(page("index.html", { search: "?erga-v=2" })),
    };
    // The frame's request that takes the prefetch owns it: its cancel ends that fetch, and nothing is answered.
    api.boot(`${PAGES}${DIR}pending.html`);
    const taken = net.asked.at(-1)!;
    const taker = port.send(page("pending.html"));
    await port.sync();
    port.post({ type: "erga-pf-cancel", id: taker });
    await until(() => taken.init?.signal?.aborted === true);
    await port.sync();
    facts.prefetchCancelled = { fetchAborted: taken.init?.signal?.aborted === true, messages: kinds(port.of(taker)) };
    // A prefetch without the app's worker is told to the watchers at once; one with it, when the frame takes it, as
    // it was made.
    const controlled = (on: boolean) => dom.set("navigator", { serviceWorker: { controller: on ? {} : null } });
    controlled(false);
    let mark = noted.length;
    api.boot(`${PAGES}${DIR}cold.html`);
    const cold = noted.slice(mark);
    controlled(true);
    api.boot(`${PAGES}${DIR}warm.html`);
    controlled(false);
    mark = noted.length;
    await port.ask(page("warm.html"));
    facts.prefetchNoted = { cold, warm: noted.slice(mark) };
    controlled(true);

    // 4. The headers of an answer that reach the page: the ten of the list, in its order, and the frame's CSP.
    facts.headers = {
      all: (await port.ask(file("all.txt")))?.headers,
      bare: (await port.ask(file("bare.txt")))?.headers,
    };

    // 5. Bodies. A view of a part of a buffer goes as that part; up to 256 KiB an answer goes whole, over it in chunks.
    const prefix = await port.ask(file("prefix.bin"));
    const limit = await port.ask(file("limit.bin"));
    const overId = port.send(file("over.bin"));
    await until(() => port.of(overId).some((m) => m.type == "erga-pf-end"));
    facts.bodies = {
      partOfBuffer: [...new Uint8Array(prefix?.body ?? [])],
      atTheLimit: kinds(port.of(limit?.id)),
      overTheLimit: kinds(port.of(overId)),
    };

    // A stream: the head once, four chunks on credit, the fifth after the page pulls; an empty read is no chunk, and a
    // message that is not of the protocol changes nothing.
    const chunks = (id: number) => port.of(id).filter((m) => m.type == "erga-pf-chunk");
    const feed = async (name: string) => {
      const id = port.send(file(name));
      await until(() => gates.has(name));
      return { id, g: gates.get(name)! };
    };
    const fed = await feed("fed-1.bin");
    fed.g.push(new Uint8Array(200 * KIB).fill(1));
    fed.g.push(new Uint8Array(70 * KIB).fill(2));
    for (const n of [3, 4, 5, 6]) fed.g.push(new Uint8Array(8).fill(n));
    await until(() => chunks(fed.id).length >= 4);
    await port.sync();
    const onCredit = chunks(fed.id).length;
    port.post({ type: "erga-pf-nudge", id: fed.id });
    await port.sync();
    const afterOtherMessage = chunks(fed.id).length;
    port.post({ type: "erga-pf-pull", id: fed.id });
    await until(() => chunks(fed.id).length >= 5);
    fed.g.push(new Uint8Array(0));
    fed.g.close();
    await until(() => port.of(fed.id).some((m) => m.type == "erga-pf-end"));
    const head = port.of(fed.id).find((m) => m.type == "erga-pf-head");
    const merged = new Uint8Array(chunks(fed.id)[0]?.data ?? []);
    facts.stream = {
      messages: kinds(port.of(fed.id)),
      head: [head?.status, head?.headers],
      merged: [merged[0], merged[200 * KIB - 1], merged[200 * KIB], merged[270 * KIB - 1]],
      onCredit,
      afterOtherMessage,
    };

    // A cancel while a chunk waits for credit: that chunk never goes, the app's body is let go, and no end follows.
    const waiting = await feed("fed-2.bin");
    waiting.g.push(new Uint8Array(270 * KIB));
    for (const n of [1, 2, 3, 4]) waiting.g.push(new Uint8Array(8).fill(n));
    await until(() => chunks(waiting.id).length >= 4);
    port.post({ type: "erga-pf-cancel", id: waiting.id });
    await until(() => waiting.g.cancelled);
    await port.sync();
    // A cancel while the viewer reads (the abort breaks the body), and one before the app has answered: no word more.
    const reading = await feed("wired-1.bin");
    reading.g.push(new Uint8Array(270 * KIB));
    await until(() => chunks(reading.id).length >= 1);
    port.post({ type: "erga-pf-cancel", id: reading.id });
    await until(() => reading.g.aborted());
    const unanswered = await feed("pending.bin");
    port.post({ type: "erga-pf-cancel", id: unanswered.id });
    await until(() => unanswered.g.aborted());
    await port.sync();
    await port.sync();
    facts.cancels = {
      whileWaiting: { bodyLetGo: waiting.g.cancelled, fetchAborted: waiting.g.aborted(), messages: kinds(port.of(waiting.id)) },
      whileReading: kinds(port.of(reading.id)),
      beforeTheAnswer: kinds(port.of(unanswered.id)),
    };

    // 6. The frame's loader is alive (it sent `erga-pf-…`), so the frame's `load` starts no retry: until the page it
    // asked for fails (not 2xx, or no answer). A file that fails says nothing about the page.
    const loadThen = async (msg?: Record<string, unknown>) => {
      if (msg) await port.ask(msg);
      dom.emitEl(frame, "load");
      const waits = timers.waits();
      dom.say(frame, { type: "erga-pf-alive" });
      return waits;
    };
    facts.loadOfTheFrame = {
      whileTheLoaderRuns: await loadThen(),
      afterThePage: await loadThen(page("p8.html")),
      afterAFile500: await loadThen(file("500.css")),
      afterAFileUnanswered: await loadThen(file("down.css")),
      afterThePage500: await loadThen(page("500.html")),
      afterThePageUnanswered: await loadThen(file("down.html", { pageHeader: true })),
      retryEndedByTheLoader: timers.waits(),
    };

    // 7. As the tab goes, the prefetch ends.
    api.boot(INDEX);
    const last = net.asked.at(-1)!;
    dom.emitWin("pagehide");
    facts.pagehideEndsPrefetch = last.init?.signal?.aborted === true;
  } finally {
    for (const p of ports) p.close();
    dom.restore();
  }
  return facts;
}

const requestsAndBodiesExpected: Facts = {
  prefetchWithoutDocument: 0,
  withoutFrame: { fetches: 0, from: false, sent: false, scale: 1 },
  strangers: { sentAfterOtherOrigin: false, sentAfterOtherWindow: false, fromOtherWindow: false, portsGiven: 0 },
  notRequests: { answered: 0, fetches: 0 },
  requests: {
    file: `GET ${FILES}a.css ${PLAIN} ${PF}`,
    page: `GET ${FILES}p1.html ${PLAIN} ${AS_PAGE} ${WITH_VER}`,
    pageByHeader: `GET ${FILES}p2.html ${PLAIN} ${AS_PAGE} ${WITH_VER}`,
    pageWithQuery: `GET ${FILES}p3.html ${PLAIN} ${AS_PAGE} ${WITH_VER}`,
    pageLoadedAgain: `GET ${FILES}p4.html ${PLAIN} ${AS_PAGE} x-erga-reload=1 ${WITH_VER}`,
    fileWithVersionQuery: `GET ${FILES}b.css ${PLAIN} ${PF}`,
    headOfPage: `HEAD ${FILES}p5.html ${PLAIN} ${AS_PAGE}`,
    rangeOfPage: `GET ${FILES}p6.html cache=no-store credentials=same-origin Range=bytes=0-3 ${AS_PAGE}`,
    rangeThatIsNoText: `GET ${FILES}c.css ${PLAIN} ${PF}`,
    fileFresh: `GET ${FILES}d.css cache=no-store credentials=same-origin ${PF} ${WITH_VER}`,
    pageFresh: `GET ${FILES}p7.html ${PLAIN} ${AS_PAGE} ${WITH_VER}`,
    freshThatIsNotTrue: `GET ${FILES}e.css ${PLAIN} ${PF}`,
    appScript: "GET /_erga/app.js cache=force-cache credentials=same-origin",
    appStyle: "GET /erga/erga.css cache=default credentials=same-origin",
  },
  noted: [
    `file ${FILES}a.css`,
    `page ${FILES}p1.html`,
    `page ${FILES}p2.html`,
    `page ${FILES}p3.html`,
    `page ${FILES}p4.html`,
    `file ${FILES}b.css`,
    `file ${FILES}c.css`,
    `file ${FILES}d.css`,
    `page ${FILES}p7.html`,
    `file ${FILES}e.css`,
    "file /_erga/app.js",
    "file /erga/erga.css",
  ],
  fetchedList: 12,
  prefetch: `GET ${FILES}index.html ${PLAIN} ${AS_PAGE} ${WITH_VER}`,
  prefetchUsed: { stillOn: true, fetches: 0, body: "body of index.html", again: `GET ${FILES}index.html ${PLAIN} ${AS_PAGE} ${WITH_VER}` },
  prefetchNotUsed: {
    head: `dropped; HEAD ${FILES}index.html ${PLAIN} ${AS_PAGE}`,
    range: `dropped; GET ${FILES}index.html cache=no-store credentials=same-origin Range=bytes=0-3 ${AS_PAGE}`,
    loadedAgain: `dropped; GET ${FILES}index.html ${PLAIN} ${AS_PAGE} x-erga-reload=1 ${WITH_VER}`,
  },
  prefetchCancelled: { fetchAborted: true, messages: [] },
  prefetchNoted: { cold: [`page ${FILES}cold.html uncontrolled`], warm: [`page ${FILES}warm.html`] },
  headers: {
    all: [
      ["content-type", "text/plain"],
      ["content-range", "bytes 0-4/5"],
      ["accept-ranges", "bytes"],
      ["content-length", "5"],
      ["content-disposition", "inline"],
      ["etag", '"e1"'],
      ["last-modified", "Thu, 01 Jan 2026 00:00:00 GMT"],
      ["cache-control", "no-cache"],
      ["referrer-policy", "no-referrer"],
      ["x-content-type-options", "nosniff"],
      ["content-security-policy", "sandbox allow-scripts"],
    ],
    bare: [["content-type", "text/plain"]],
  },
  bodies: {
    partOfBuffer: [10, 20, 30, 40],
    atTheLimit: [`answer 200 ${256 * KIB}`],
    overTheLimit: ["head 200", `chunk ${256 * KIB + 1}`, "end"],
  },
  stream: {
    messages: ["head 200", `chunk ${270 * KIB}`, "chunk 8", "chunk 8", "chunk 8", "chunk 8", "end"],
    head: [200, [["content-type", "application/octet-stream"]]],
    merged: [1, 1, 2, 2],
    onCredit: 4,
    afterOtherMessage: 4,
  },
  cancels: {
    whileWaiting: { bodyLetGo: true, fetchAborted: true, messages: ["head 200", `chunk ${270 * KIB}`, "chunk 8", "chunk 8", "chunk 8"] },
    whileReading: ["head 200", `chunk ${270 * KIB}`],
    beforeTheAnswer: [],
  },
  loadOfTheFrame: {
    whileTheLoaderRuns: [],
    afterThePage: [],
    afterAFile500: [],
    afterAFileUnanswered: [],
    afterThePage500: [600],
    afterThePageUnanswered: [600],
    retryEndedByTheLoader: [],
  },
  pagehideEndsPrefetch: true,
};

async function documentCopy(): Promise<Facts> {
  const facts: Facts = {};
  const dom = makeFakeDom({ metas: { ...METAS, "erga-person": "ada" } });
  const ports: MessagePort[] = [];
  try {
    fakeTimers(dom);
    const storage = fakeStorage(dom);
    // The app: a file's answer says the document's version when the request asks for it. `answers` has the others.
    let version = "v1";
    const answers: Record<string, (ver: Record<string, string>) => Response | Promise<Response>> = {};
    const net = fakeFetch(dom, (name, asked) => {
      const ver: Record<string, string> =
        (asked.init?.headers as Record<string, string>)?.[VER_HEADER] == "1" ? { [VER_HEADER]: version } : {};
      return (
        answers[name]?.(ver) ??
        new Response(`${name} ${version}`, { status: 200, statusText: "OK", headers: { "content-type": "text/css", ...ver } })
      );
    });
    viewerFrames(PAGES);
    const api = dom.win.ergaFrames;
    const port = pagePort(openPortFor(dom, dom.initialFrame));
    ports.push(port.port);
    const lineOf = async (msg: Record<string, unknown>) => {
      const n = net.asked.length;
      await port.ask(msg);
      return asLine(net.asked[n]);
    };
    const key = (person: string, doc: string, ver: string, rel: string) => docFileCacheKey(APP, person, doc, ver, rel);
    const has = (ver: string, rel: string) => storage.stores.get(DOC_FILES_CACHE)?.has(key("ada", "doc1", ver, rel)) === true;
    /** The copy's addresses, short (null: the browser has no such cache). */
    const copy = () => {
      const store = storage.stores.get(DOC_FILES_CACHE);
      return store ? [...store.keys()].map((k) => k.replace(`${APP}/__erga_doc_cache/`, "")).sort() : null;
    };
    /** Where style.css comes from now: the copy, or a fetch. */
    const styleFrom = async () => {
      const n = net.asked.length;
      const a = await port.ask(file("style.css"));
      return `${net.asked.length == n ? "copy" : "fetch"}: ${text(a?.body)}`;
    };
    const INDEX_PAGE = page("index.html");
    const CSS = { "content-type": "text/css", etag: '"s1"', "x-erga-frame-csp": "sandbox" };
    answers["style.css"] = (ver) => new Response("css", { status: 200, statusText: "OK", headers: { ...CSS, ...ver } });

    // 1. A page that the app refuses, in a browser with no copy: no cache is made for the clearing.
    answers["index.html"] = () => new Response("no", { status: 401 });
    await port.ask(INDEX_PAGE);
    await port.sync();
    delete answers["index.html"];
    facts.refusedWithNoCopy = copy();

    // 2. Before a live page answer says the version, a file is fetched without a word about versions, and not kept.
    const OTHERS = [key("ada", "doc1", "v0", "old.css"), key("bob", "doc1", "v1", "style.css"), key("ada", "doc2", "v1", "style.css")];
    for (const k of [...OTHERS, key("ada", "doc1", "v1", "kept.css")]) storage.seed(DOC_FILES_CACHE, k, "seeded");
    facts.locked = { request: await lineOf(file("style.css")), copy: copy() };

    // 3. The page's live answer unlocks its version: this person's files of that version stay, the document's other
    // copies go (an older version's, another person's), another document's are not touched.
    await port.ask(INDEX_PAGE);
    await until(() => !has("v0", "old.css"));
    facts.unlocked = copy();

    // 4. Now a file is asked with the version, and its answer is kept: the headers the page gets, and the frame's CSP.
    const firstRequest = await lineOf(file("style.css"));
    await until(() => has("v1", "style.css"));
    facts.firstRead = { request: firstRequest, kept: storage.kept(DOC_FILES_CACHE, key("ada", "doc1", "v1", "style.css")) };
    // From then on the copy answers, with no fetch and no new write, each time (an empty query is no query).
    const fromCopy = async (more?: Record<string, unknown>) => {
      const n = net.asked.length;
      const puts = storage.state.puts;
      const a = await port.ask(file("style.css", more));
      return {
        fetches: net.asked.length - n,
        writes: storage.state.puts - puts,
        status: a?.status,
        headers: a?.headers,
        body: text(a?.body),
      };
    };
    facts.secondRead = await fromCopy();
    facts.thirdRead = await fromCopy({ search: "" });

    // 5. Requests that the copy does not answer: each is fetched, and the copy is there after them.
    facts.pastTheCopy = {
      head: await lineOf(file("style.css", { method: "HEAD" })),
      range: await lineOf(file("style.css", { range: "bytes=0-1" })),
      query: await lineOf(file("style.css", { search: "?x=1" })),
      fresh: await lineOf(file("style.css", { bypass: true })),
      asPage: await lineOf(page("style.css")),
      after: await styleFrom(),
    };

    // 6. Answers that do not go into the copy, and do not clear it: not found, not to be stored, and the offline
    // copy's own (of this version, or of an older one).
    answers["missing.css"] = () => new Response("none", { status: 404 });
    answers["nostore.css"] = (ver) => new Response("n", { status: 200, headers: { "cache-control": "private, No-Store", ...ver } });
    answers["offline.css"] = (ver) => new Response("o", { status: 200, headers: { [KEPT_AT]: "1", ...ver } });
    answers["older.css"] = () => new Response("o", { status: 200, headers: { [KEPT_AT]: "1", [VER_HEADER]: "v0" } });
    for (const name of ["missing.css", "nostore.css", "offline.css", "older.css"]) await port.ask(file(name));
    await port.sync();
    facts.notKept = { copy: copy(), after: await styleFrom() };

    // 7. A browser that cannot list its databases cannot have the "signed out" mark: the copy answers.
    storage.state.cannotList = true;
    facts.cannotListDatabases = await styleFrom();
    storage.state.cannotList = false;

    // 8. A file's answer of another version: the document moved on. The copy is cleared and locked.
    version = "v2";
    await port.ask(file("moved.css"));
    await until(() => !has("v1", "style.css"));
    facts.movedOn = { copy: copy(), next: await lineOf(file("b.css")) };

    // 9. The page's answer unlocks v2. A page answer with no version locks the copy and leaves it: the next unlock of
    // the same version finds the file.
    const unlockAndKeep = async () => {
      await port.ask(INDEX_PAGE);
      await port.ask(file("style.css"));
      await until(() => has("v2", "style.css"));
    };
    await unlockAndKeep();
    answers["index.html"] = () => new Response("page", { status: 200 });
    await port.ask(INDEX_PAGE);
    const lockedRequest = await lineOf(file("style.css"));
    delete answers["index.html"];
    await port.ask(INDEX_PAGE);
    facts.pageWithoutVersion = { request: lockedRequest, copy: copy(), after: await styleFrom() };

    // 10. Page answers that unlock nothing, each with a version in it: a failure, a redirect, the offline copy's own.
    api.invalidateVer();
    const noUnlock: Record<string, string> = {};
    const pages: [string, ResponseInit][] = [
      ["failure", { status: 500, headers: { [VER_HEADER]: "v2" } }],
      ["redirect", { status: 200, headers: { "x-erga-redirect": `${DIR}other.html`, [VER_HEADER]: "v2" } }],
      ["offlineCopy", { status: 200, headers: { [KEPT_AT]: "1", [VER_HEADER]: "v2" } }],
    ];
    for (const [name, init] of pages) {
      answers["index.html"] = () => new Response("page", init);
      await port.ask(INDEX_PAGE);
      noUnlock[name] = await lineOf(file("b.css"));
    }
    delete answers["index.html"];
    facts.pagesThatUnlockNothing = noUnlock;

    // 11. Refused (403 on a file, 401 on the page): the copy is cleared and locked. A refused app script says nothing
    // about the document.
    await unlockAndKeep();
    answers["app.js"] = () => new Response("no", { status: 403 });
    await port.ask({ method: "GET", path: "/_erga/app.js" });
    await port.sync();
    const afterAppScript = await styleFrom();
    answers["secret.css"] = () => new Response("no", { status: 403 });
    await port.ask(file("secret.css"));
    await until(() => !has("v2", "style.css"));
    const afterFile = { copy: copy(), next: await lineOf(file("b.css")) };
    await unlockAndKeep();
    answers["index.html"] = () => new Response("no", { status: 401 });
    await port.ask(INDEX_PAGE);
    await until(() => !has("v2", "style.css"));
    delete answers["index.html"];
    facts.refused = { appScript403: afterAppScript, file403: afterFile, page401: { copy: copy(), next: await lineOf(file("b.css")) } };

    // 12. The shell's own clearing (the room closed on this person) clears and locks too.
    await unlockAndKeep();
    await api.clearDocCache();
    facts.clearedByTheShell = { copy: copy(), next: await lineOf(file("b.css")) };

    // 13. Signed out (the mark is there): the copy answers nothing, and the whole cache goes.
    await unlockAndKeep();
    storage.state.databases.push(SIGNED_OUT);
    const signedOutRead = await styleFrom();
    await until(() => !storage.stores.has(DOC_FILES_CACHE));
    storage.state.databases.pop();
    facts.signedOut = { read: signedOutRead, caches: [...storage.stores.keys()], next: await lineOf(file("b.css")) };

    // 14. A file on its way while the person signs out, or while the version is let go: its answer is not written.
    const onItsWay = async (name: string, meanwhile: () => void) => {
      let release = () => {};
      let asked = false;
      answers[name] = (ver) =>
        new Promise<Response>((answer) => {
          asked = true;
          release = () => answer(new Response("late", { status: 200, headers: ver }));
        });
      const puts = storage.state.puts;
      const id = port.send(file(name));
      await until(() => asked);
      meanwhile();
      release();
      await until(() => !!port.answer(id));
      await port.sync();
      return { writes: storage.state.puts - puts, copy: copy() };
    };
    storage.seed(DOC_FILES_CACHE, OTHERS[2]!, "seeded");
    await port.ask(INDEX_PAGE);
    const signOutOnTheWay = await onItsWay("late1.css", () => storage.state.databases.push(SIGNED_OUT));
    storage.state.databases.pop();
    const lockOnTheWay = await onItsWay("late2.css", () => api.invalidateVer());
    facts.onItsWay = { signedOut: signOutOnTheWay, versionLetGo: lockOnTheWay };

    // 15. The same two as the browser writes the file: signed out, the whole cache goes; the version let go, the file.
    await port.ask(INDEX_PAGE);
    storage.state.onPut = () => api.invalidateVer();
    let puts = storage.state.puts;
    await port.ask(file("race1.css"));
    await until(() => storage.state.puts > puts);
    await port.sync();
    const lockedAsWritten = copy();
    await port.ask(INDEX_PAGE);
    storage.state.onPut = () => storage.state.databases.push(SIGNED_OUT);
    puts = storage.state.puts;
    await port.ask(file("race2.css"));
    await until(() => storage.state.puts > puts && !storage.stores.has(DOC_FILES_CACHE));
    facts.asTheBrowserWrites = { versionLetGo: lockedAsWritten, signedOut: [...storage.stores.keys()] };
  } finally {
    for (const p of ports) p.close();
    dom.restore();
  }
  return facts;
}

const LOCKED = `${PLAIN} ${PF}`;
const OTHER_DOCUMENT = "doc2/ada/v1/style.css";
const documentCopyExpected: Facts = {
  refusedWithNoCopy: null,
  locked: {
    request: `GET ${FILES}style.css ${LOCKED}`,
    copy: ["doc1/ada/v0/old.css", "doc1/ada/v1/kept.css", "doc1/bob/v1/style.css", OTHER_DOCUMENT],
  },
  unlocked: ["doc1/ada/v1/kept.css", OTHER_DOCUMENT],
  firstRead: {
    request: `GET ${FILES}style.css ${LOCKED} ${WITH_VER}`,
    kept: {
      status: 200,
      statusText: "OK",
      headers: [
        ["content-type", "text/css"],
        ["etag", '"s1"'],
        ["x-erga-frame-csp", "sandbox"],
      ],
      body: "css",
    },
  },
  secondRead: {
    fetches: 0,
    writes: 0,
    status: 200,
    headers: [
      ["content-type", "text/css"],
      ["etag", '"s1"'],
      ["content-security-policy", "sandbox"],
    ],
    body: "css",
  },
  thirdRead: {
    fetches: 0,
    writes: 0,
    status: 200,
    headers: [
      ["content-type", "text/css"],
      ["etag", '"s1"'],
      ["content-security-policy", "sandbox"],
    ],
    body: "css",
  },
  pastTheCopy: {
    head: `HEAD ${FILES}style.css ${LOCKED}`,
    range: `GET ${FILES}style.css cache=no-store credentials=same-origin Range=bytes=0-1 ${PF}`,
    query: `GET ${FILES}style.css ${LOCKED}`,
    fresh: `GET ${FILES}style.css cache=no-store credentials=same-origin ${PF} ${WITH_VER}`,
    asPage: `GET ${FILES}style.css ${PLAIN} ${AS_PAGE} ${WITH_VER}`,
    after: "copy: css",
  },
  notKept: { copy: ["doc1/ada/v1/kept.css", "doc1/ada/v1/style.css", OTHER_DOCUMENT], after: "copy: css" },
  cannotListDatabases: "copy: css",
  movedOn: { copy: [OTHER_DOCUMENT], next: `GET ${FILES}b.css ${LOCKED}` },
  pageWithoutVersion: { request: `GET ${FILES}style.css ${LOCKED}`, copy: ["doc1/ada/v2/style.css", OTHER_DOCUMENT], after: "copy: css" },
  pagesThatUnlockNothing: {
    failure: `GET ${FILES}b.css ${LOCKED}`,
    redirect: `GET ${FILES}b.css ${LOCKED}`,
    offlineCopy: `GET ${FILES}b.css ${LOCKED}`,
  },
  refused: {
    appScript403: "copy: css",
    file403: { copy: [OTHER_DOCUMENT], next: `GET ${FILES}b.css ${LOCKED}` },
    page401: { copy: [OTHER_DOCUMENT], next: `GET ${FILES}b.css ${LOCKED}` },
  },
  clearedByTheShell: { copy: [OTHER_DOCUMENT], next: `GET ${FILES}b.css ${LOCKED}` },
  signedOut: { read: "fetch: css", caches: [], next: `GET ${FILES}b.css ${LOCKED}` },
  onItsWay: { signedOut: { writes: 0, copy: [OTHER_DOCUMENT] }, versionLetGo: { writes: 0, copy: [OTHER_DOCUMENT] } },
  asTheBrowserWrites: { versionLetGo: [OTHER_DOCUMENT], signedOut: [] },
};

async function loadsAndSwaps(): Promise<Facts> {
  const facts: Facts = {};
  const dom = makeFakeDom({ metas: METAS, hash: "#top" });
  try {
    const timers = fakeTimers(dom);
    fakeFetch(dom, () => undefined);
    viewerFrames(PAGES);
    const api = dom.win.ergaFrames;
    const cur = () => dom.curFrame()!;
    const load = (el = cur()) => dom.emitEl(el, "load");
    const told = (el: FakeEl, type: string) => el.posted.filter((p) => p.msg?.type == type).length;
    const keyOf = (el: FakeEl) => /erga-keep=([^&#]+)/.exec(el.src)?.[1];
    /** A frame as the viewer made it: its address as it went into the document, the address it loads, its style. */
    const made = (el: FakeEl) => ({
      insertedWith: el.srcWhenInserted,
      loads: el.src.replace(/erga-keep=[0-9a-z-]+/, "erga-keep=KEY"),
      style: el.style.cssText,
    });

    // 1. The first load. A silent `load` (the browser's error page) starts a wait, then a fresh hidden frame, which
    // went into the document with no address. Its own silent load waits longer; a late `load` of the frame that is
    // gone changes nothing.
    api.boot(INDEX);
    const f0 = cur();
    load();
    const firstWait = timers.waits();
    timers.fire();
    const f1 = cur();
    load();
    const secondWait = [...timers.pending.keys()].join();
    load(f0);
    facts.silentFirstLoad = {
      wait: firstWait,
      replaced: f1 != f0 && f0.removed,
      retry: made(f1),
      isTheFrame: api.frame == f1,
      secondWait: timers.waits(),
      lateLoadOfTheOldFrame: [...timers.pending.keys()].join() == secondWait ? "same wait" : "new wait",
    };

    // 2. The page must load again while that load is on: a fresh frame, shown, and the retry's wait is over.
    api.reload("?v=1");
    const f2 = cur();
    facts.reloadWhileLoading = { waits: timers.waits(), frame: made(f2) };
    // A frame that has said a word is alive: its `load` starts no retry. Its hello, with the focus elsewhere, tells
    // it of no focus and gives it none. From then on it can be sent to, a port along.
    dom.say(f2, { type: "erga-nav" });
    load();
    const afterAWord = timers.waits();
    dom.say(f2, { type: "erga-hello" });
    const ch = new MessageChannel();
    const sent = api.send({ type: "port" }, [ch.port2]);
    facts.spoken = {
      loadAfterAWord: afterAWord,
      focusTold: told(f2, "erga-focus"),
      focused: f2.focused,
      sent,
      portGoesAlong: f2.posted.at(-1)?.transfer?.[0] == ch.port2,
    };
    ch.port1.close();
    ch.port2.close();

    // 3. Loaded again with the page in view: the new frame goes in hidden, with no address yet. Its loader fails: the
    // old page stays. Then the new page is up: the old one, which has spoken, is told to leave; nobody had the focus,
    // so nobody gets it. The person presses in the old page meanwhile: as the new one takes its place, it takes the
    // focus too.
    api.reload("");
    const f3 = cur();
    const mounted = made(f3);
    dom.say(f3, { type: "erga-pf-error" });
    const oldStays = !f2.removed && cur() == f3;
    dom.say(f3, { type: "erga-hello" });
    const up = { leaveTold: told(f2, "erga-leave"), focused: f3.focused, waits: timers.waits() };
    dom.setActive(f2);
    dom.say(f3, { type: "erga-placed", keep: keyOf(f3) });
    facts.swap = { mounted, oldStays, up, shown: { oldGone: f2.removed, focused: f3.focused, style: f3.style.cssText } };
    timers.fire();
    // The same with the focus elsewhere: the new frame gets none.
    dom.setActive(null);
    api.reload("");
    const f4 = cur();
    dom.say(f4, { type: "erga-hello" });
    dom.say(f4, { type: "erga-placed", keep: keyOf(f4) });
    facts.swapWithoutFocus = { oldGone: f3.removed, focused: f4.focused };
    timers.fire();

    // 4. Loaded again twice, the second time as the new page was up: its frame is replaced, hidden, under the old
    // page. Its silent load waits; the first load's wait ends meanwhile, and that retry's wait goes on. The new page
    // never comes: after the retries the old page is the frame again, and is told so.
    api.reload("");
    dom.say(cur(), { type: "erga-hello" });
    api.reload("?v=2");
    const f6 = cur();
    load();
    const bothWaits = timers.waits();
    timers.fire();
    facts.reloadDuringSwap = { frame: made(f6), oldStays: !f4.removed, waits: bothWaits, afterTheFirstWaitEnds: timers.waits() };
    for (let i = 0; i < 3; i++) {
      timers.fire();
      load();
    }
    facts.swapGivenUp = { oldIsTheFrame: cur() == f4, stopTold: told(f4, "erga-reload-stop"), waits: timers.waits() };

    // 5. A page that Erga itself answers ("missing", "unavailable", its loader's error) settles the load: the hidden
    // retry shows, and nothing waits.
    const settledBy = (type: string) => {
      api.boot(INDEX);
      api.reload("");
      load();
      timers.fire();
      const hidden = cur().style.cssText;
      dom.say(cur(), { type });
      return `${hidden} -> ${cur().style.cssText}; waits: ${timers.waits().length}`;
    };
    facts.settled = {
      missing: settledBy("erga-missing"),
      unavailable: settledBy("erga-unavailable"),
      loaderError: settledBy("erga-pf-error"),
    };

    // 6. That last page (the loader's error) never spoke. Loaded again under it: its loader's word does not vouch for
    // the new frame, and as the new page fails or comes, nothing is sent to it.
    const quiet = cur();
    api.reload("");
    openPortFor(dom, quiet).close();
    load();
    const waitOfTheNewFrame = timers.waits();
    for (let i = 0; i < 3; i++) {
      timers.fire();
      load();
    }
    const back = cur() == quiet;
    const stopTold = told(quiet, "erga-reload-stop");
    api.reload("");
    dom.say(cur(), { type: "erga-hello" });
    facts.quietOldPage = { waitOfTheNewFrame, back, stopTold, leaveTold: told(quiet, "erga-leave") };
    dom.say(cur(), { type: "erga-placed", keep: keyOf(cur()) });
    timers.fire();

    // 7. The focus crossing, twice: each time the frame gives the focus up and takes it again.
    const f = cur();
    const before = [f.blurred, f.focused];
    for (let i = 0; i < 2; i++) {
      dom.setActive(f);
      dom.emitWin("focus", { target: dom.win });
      timers.fire();
    }
    facts.focusCrossings = [f.blurred - before[0]!, f.focused - before[1]!];
  } finally {
    dom.restore();
  }
  return facts;
}

const HIDDEN = "opacity: 0";
const loadsAndSwapsExpected: Facts = {
  silentFirstLoad: {
    wait: [600],
    replaced: true,
    retry: { insertedWith: "", loads: INDEX, style: HIDDEN },
    isTheFrame: true,
    secondWait: [1400],
    lateLoadOfTheOldFrame: "same wait",
  },
  reloadWhileLoading: { waits: [], frame: { insertedWith: "", loads: `${INDEX}?v=1&erga-keep=KEY#top`, style: "" } },
  spoken: { loadAfterAWord: [], focusTold: 0, focused: 0, sent: true, portGoesAlong: true },
  swap: {
    mounted: { insertedWith: "", loads: `${INDEX}?erga-keep=KEY#top`, style: HIDDEN },
    oldStays: true,
    up: { leaveTold: 1, focused: 0, waits: [4000] },
    shown: { oldGone: true, focused: 1, style: "" },
  },
  swapWithoutFocus: { oldGone: true, focused: 0 },
  reloadDuringSwap: {
    frame: { insertedWith: "", loads: `${INDEX}?v=2&erga-keep=KEY#top`, style: HIDDEN },
    oldStays: true,
    waits: [4000, 600],
    afterTheFirstWaitEnds: [600],
  },
  swapGivenUp: { oldIsTheFrame: true, stopTold: 1, waits: [] },
  settled: {
    missing: `${HIDDEN} -> ; waits: 0`,
    unavailable: `${HIDDEN} -> ; waits: 0`,
    loaderError: `${HIDDEN} -> ; waits: 0`,
  },
  quietOldPage: { waitOfTheNewFrame: [600], back: true, stopTold: 0, leaveTold: 0 },
  focusCrossings: [2, 2],
};

export const HISTORIES = { requestsAndBodies, documentCopy, loadsAndSwaps } satisfies Record<string, () => Promise<Facts>>;
export const EXPECTED: Record<keyof typeof HISTORIES, Facts> = {
  requestsAndBodies: requestsAndBodiesExpected,
  documentCopy: documentCopyExpected,
  loadsAndSwaps: loadsAndSwapsExpected,
};
