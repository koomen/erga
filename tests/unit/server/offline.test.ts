// Offline editing's pure parts: the page the editor puts in the browser's copy is the page the server makes from
// the same text (shared/page-html.ts, pageAgain), the address a page is kept under, and the app-origin offline worker
// (client/inline/offline-sw.ts).

import { afterAll, afterEach, expect, test } from "bun:test";
import offlineWorker from "../../../client/inline/offline-sw.ts";
import { headIn, pageAgain, pageOf, sourceDigest, textIn } from "../../../shared/page-html.ts";
import { keptAddress, pencilAddress } from "../../../shared/offline.ts";
import type { AssetManifest } from "../../../shared/assets.ts";
import { useAssets } from "../../../server/pages/index.ts";
import { inlineCall } from "../../../server/pages/inline.ts";
import { readerPage } from "../../../server/pages/reader.ts";

const SHELL = "https://erga.test",
  PREFIX = "/ada/notes/",
  ADDRESS = `${SHELL}/ada/notes`;

const MANIFEST: AssetManifest = {
  files: { "frame.js": "/_erga/frame-bbbb2222.js", "tools.js": "/_erga/tools-cccc3333.js" },
  deps: { "frame.js": ["/_erga/chunk-gggg7777.js"], "tools.js": [] },
  frame: ["/_erga/frame-bbbb2222.js", "/_erga/chunk-gggg7777.js", "/_erga/tools-cccc3333.js"],
  integrity: {
    "/_erga/frame-bbbb2222.js": "sha384-frame",
    "/_erga/chunk-gggg7777.js": "sha384-chunk",
    "/_erga/tools-cccc3333.js": "sha384-tools",
  },
  fonts: {
    css: "@font-face{font-family:'Erga Inter';font-display:swap;src:url(/_erga/fonts/inter-iiii9999.woff2) format('woff2')}",
    preload: "/_erga/fonts/inter-iiii9999.woff2",
  },
};

afterEach(() => useAssets(null));
afterAll(() => useAssets(null));

test("the page made again from another text is the page the pages origin makes from it, for a reader and an editor", () => {
  const before = `<!doctype html><html><head><title>A</title></head><body><p>Milk</p></body></html>`;
  const after = `<!doctype html><html><head><title>A</title></head><body><p>Milk, <b>eggs</b></p></body></html>`;
  const bare = `<p>Milk</p>`,
    doctype = `<!doctype html><p>Milk</p>`,
    html = `<html><body><p>Milk</p></body></html>`;
  for (const editor of [false, true])
    for (const from of [before, bare, doctype, html]) {
      const served = readerPage(from, { shell: SHELL, prefix: PREFIX, address: ADDRESS, src: sourceDigest(from), editor, worker: true });
      const head = headIn(served);
      expect(head).not.toBeNull();
      expect(pageAgain(head!, after)).toBe(
        readerPage(after, { shell: SHELL, prefix: PREFIX, address: ADDRESS, src: sourceDigest(after), editor, worker: true })
      );
    }
  expect(headIn(before), "a page Erga didn't make").toBeNull();
  expect(pageAgain("<script data-erga>x</script>", after), "a head that names no text").toBeNull();
});

test("headIn and pageAgain keep all four editor scripts, and no typeface", () => {
  useAssets(MANIFEST);
  const before = `<!doctype html><html><head><title>A</title></head><body><p>Milk</p></body></html>`;
  const after = `<!doctype html><html><head><title>A</title></head><body><p>Milk, <b>eggs</b></p></body></html>`;
  for (const editor of [false, true]) {
    const served = readerPage(before, { shell: SHELL, prefix: PREFIX, address: ADDRESS, src: sourceDigest(before), editor, worker: true });
    const head = headIn(served);
    expect(head).not.toBeNull();
    expect(head!).not.toContain("@font-face");
    if (editor) {
      expect(head!).toContain(`<script type="importmap" data-erga>`);
      for (const name of ["page-problems", "page-live-watch", "page-text-guard", "page-editing-api"] as const)
        expect(head!, name).toContain(`try{${inlineCall(name)}}catch(e){setTimeout(()=>{throw e})}`);
      expect(head!.match(/<script data-erga>/g)?.length, "Erga's inline scripts are one").toBe(1);
    }
    expect(pageAgain(head!, after)).toBe(
      readerPage(after, { shell: SHELL, prefix: PREFIX, address: ADDRESS, src: sourceDigest(after), editor, worker: true })
    );
  }
});

test("pageAgain updates only the reader config's src, never an importmap, style or editor.src", () => {
  const after = `<p>After</p>`;
  const digest = sourceDigest(after);
  expect(pageAgain(`<script type="importmap" data-erga>{"imports":{"src":"fake"}}</script>`, after)).toBeNull();
  expect(pageAgain(`<style data-erga>/* "prefix":"/t/x/","src":"fake" */</style>`, after)).toBeNull();
  const fakeHead =
    `<script type="importmap" data-erga>{"imports":{"src":"keep-map","prefix":"/t/x/"}}</script>` +
    `<script data-erga>r({"shell":"${SHELL}","prefix":"/t/a\\"b/","src":"old","worker":true,"editor":{"src":"/erga/room.js"}});</script>` +
    `<style data-erga>/* "src":"keep-css" */</style>`;
  const rebuilt = pageAgain(fakeHead, after)!;
  expect(rebuilt).toContain(`"src":"keep-map"`);
  expect(rebuilt).toContain(`"src":"keep-css"`);
  expect(rebuilt).toContain(`"editor":{"src":"/erga/room.js"}`);
  expect(rebuilt).toContain(`"prefix":"/t/a\\"b/","src":"${digest}"`);
});

test("a page is kept under its address without the editor's marks or its hash, apart from the file as a script fetches it", () => {
  expect(keptAddress("https://a-b.erga-pages.test/t/tok/blog/x.html?erga-edit&erga-y=40#3")).toBe(
    "https://a-b.erga-pages.test/t/tok/blog/x.html?erga-page="
  );
  expect(keptAddress("https://erga.test/ada/notes?edit")).toBe("https://erga.test/ada/notes?edit=&erga-page=");
});

// Was a bug (erga.dev, 22 November): a tab opened in the viewer, then the pencil, had no copy at ?edit. A reload with
// no answer from the server failed.
test("a page's other address is the same page's with ?edit or without, as the pencil writes it: one copy answers both", () => {
  const viewer = keptAddress("https://erga.test/ada/notes?user=Ada#3"),
    editor = keptAddress("https://erga.test/ada/notes?user=Ada&edit#3");
  expect(pencilAddress(viewer)).toBe(editor);
  expect(pencilAddress(editor)).toBe(viewer);
  expect(pencilAddress(keptAddress("https://erga.test/ada/notes"))).toBe(keptAddress("https://erga.test/ada/notes?edit"));
});

/** Runs offlineWorker in a stubbed service-worker global and returns helpers to dispatch fetch and message events. */
function runWorker(
  origin: string,
  fetcher: (r: Request) => Promise<Response>,
  opts: { onLine?: boolean; cached?: Record<string, Response> } = {}
) {
  const listeners = new Map<string, ((e: any) => void)[]>();
  const keys = ["self", "location", "fetch", "caches", "navigator"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const swSelf = {
    addEventListener(type: string, fn: (e: any) => void) {
      (listeners.get(type) ?? (listeners.set(type, []), listeners.get(type)!)).push(fn);
    },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  let online = opts.onLine ?? true;
  Object.defineProperty(globalThis, "self", { value: swSelf, configurable: true });
  Object.defineProperty(globalThis, "location", { value: new URL(origin), configurable: true });
  Object.defineProperty(globalThis, "fetch", { value: fetcher, configurable: true });
  const stored = new Map<string, Response>(Object.entries(opts.cached ?? {}));
  Object.defineProperty(globalThis, "caches", {
    value: {
      match: async (k: string) => stored.get(k)?.clone(),
      open: async () => ({
        match: async (k: string | Request) => stored.get(typeof k == "string" ? k : k.url)?.clone(),
        put: async (k: string | Request, res: Response) => {
          stored.set(typeof k == "string" ? k : k.url, res);
        },
        keys: async () => [],
        delete: async (k: string | Request) => stored.delete(typeof k == "string" ? k : k.url),
      }),
      delete: async () => {
        stored.clear();
        return true;
      },
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: {
      get onLine() {
        return online;
      },
    },
    configurable: true,
  });
  offlineWorker();
  const dispatchFetch = (req: Partial<Request> & { url: string }, resultingClientId = "") => {
    const fakeReq = {
      url: req.url,
      method: req.method ?? "GET",
      headers: new Headers(req.headers),
      mode: req.mode ?? "same-origin",
      destination: req.destination ?? "",
      cache: req.cache ?? "default",
      credentials: req.credentials ?? "same-origin",
      referrerPolicy: req.referrerPolicy ?? "",
    } as unknown as Request;
    let responded: Promise<Response> | null = null as Promise<Response> | null;
    const waited: Promise<unknown>[] = [];
    for (const fn of listeners.get("fetch") ?? [])
      fn({
        request: fakeReq,
        resultingClientId,
        respondWith(p: Promise<Response>) {
          responded = p;
        },
        waitUntil(p: Promise<unknown>) {
          waited.push(p);
        },
      });
    return { responded: responded as Promise<Response> | null, waited };
  };
  const dispatchMessage = async (data: unknown) => {
    const waited: Promise<unknown>[] = [];
    for (const fn of listeners.get("message") ?? []) fn({ data, waitUntil: (p: Promise<unknown>) => waited.push(p) });
    await Promise.all(waited);
  };
  const restore = () => {
    for (const k of keys) {
      const desc = saved[k];
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  };
  return {
    dispatchFetch,
    dispatchMessage,
    stored,
    setOnline: (v: boolean) => {
      online = v;
    },
    restore,
  };
}

test("app-origin service worker skips gate paths, app iframes, only-if-cached, and cross-origin erga-keep; fails soft on network error", async () => {
  const fetched: Request[] = [];
  const w = runWorker("https://erga.example", async (r) => {
    fetched.push(r);
    throw new TypeError("Failed to fetch");
  });
  try {
    // Gate paths, app-origin iframe navigations, and DevTools only-if-cached requests go straight to the network.
    // On the way back from single sign-on, only the browser sends Sec-Fetch-Dest: document on each redirect.
    for (const path of ["/_edge/sign-in", "/_edge/callback", "/?from=home", "/documents?from=home", "/setup?t=link", "/setup/admin"])
      expect(w.dispatchFetch({ url: `https://erga.example${path}`, mode: "navigate", destination: "document" }).responded, path).toBeNull();
    expect(w.dispatchFetch({ url: "https://erga.example/some-page", mode: "navigate", destination: "iframe" }).responded).toBeNull();
    expect(
      w.dispatchFetch({ url: "https://erga.example/_home?edit", mode: "navigate", destination: "document", cache: "only-if-cached" })
        .responded
    ).toBeNull();
    // A document's own API (the editor's start: the room's state) is never answered from a copy.
    expect(w.dispatchFetch({ url: "https://erga.example/d/abcd1234/api/start" }).responded).toBeNull();
    expect(w.dispatchFetch({ url: "https://erga.example/d/abcd1234/api/undo" }).responded).toBeNull();
    // Cross-origin frame URLs passed in erga-keep are never fetched from the app origin (no CORS error).
    await w.dispatchMessage({
      type: "erga-keep",
      urls: ["https://abcd1234--home.pages.example.net/_home/index.html?erga-edit"],
      page: null,
    });
    expect(fetched).toEqual([]);
    // A failed fetch on a navigation with no cached copy resolves softly to a 503 HTML page instead of rejecting.
    const nav = w.dispatchFetch({ url: "https://erga.example/_home?edit", mode: "navigate", destination: "document" });
    expect(nav.responded).not.toBeNull();
    const res = await nav.responded!;
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toContain("Try again");
    // A failed fetch on a subresource with no cached copy resolves to a network error Response instead of rejecting.
    const sub = w.dispatchFetch({ url: "https://erga.example/style.css", mode: "same-origin", destination: "style" });
    expect((await sub.responded!).type).toBe("error");
    // /new, /scratch, and per-document /d/<id>/api/* endpoints bypass the offline worker completely.
    expect(
      w.dispatchFetch({ url: "https://erga.example/new?template=page", mode: "navigate", destination: "document" }).responded
    ).toBeNull();
    expect(w.dispatchFetch({ url: "https://erga.example/scratch", mode: "navigate", destination: "document" }).responded).toBeNull();
    expect(w.dispatchFetch({ url: "https://erga.example/d/abc12345/api/undo", mode: "same-origin" }).responded).toBeNull();
  } finally {
    w.restore();
  }
});

test("AWS sign-in and its redirects stay browser navigations through the last document, in this tab only", async () => {
  const fetched: string[] = [];
  const w = runWorker(SHELL, async (r) => {
    fetched.push(r.url);
    return new Response("Notes");
  });
  try {
    const callback = `${SHELL}/oauth2/idpresponse?code=example`;
    const page = `${ADDRESS}?edit`;
    const navigate = (url: string, id: string) => w.dispatchFetch({ url, mode: "navigate", destination: "document" }, id).responded;
    for (const url of [callback, SHELL + "/auth/sign-in", SHELL + "/auth/sso", page]) expect(navigate(url, "return"), url).toBeNull();
    await w.dispatchMessage({ type: "erga-keep", page: callback, urls: [callback] });
    expect(fetched).toEqual([]);
    expect(w.stored.size).toBe(0);
    expect(await (await navigate(page, "other"))?.text()).toBe("Notes");
  } finally {
    w.restore();
  }
});

test("Documents asks the worker to keep the list after sign-in, then opens offline", async () => {
  const url = `${SHELL}/documents`;
  let requests = 0;
  const w = runWorker(SHELL, async () => new Response(`List ${++requests}`));
  try {
    await w.dispatchMessage({ type: "erga-sign-in", until: Date.now() + 30_000 });
    await w.dispatchMessage({ type: "erga-keep", page: url });
    expect(requests).toBe(0);
    for (const path of ["/oauth2/idpresponse", "/documents"]) {
      w.dispatchFetch({ url: SHELL + path, mode: "navigate", destination: "document" }, "login");
    }
    await w.dispatchMessage({ type: "erga-keep", page: url });
    w.setOnline(false);
    const nav = w.dispatchFetch({ url, mode: "navigate", destination: "document" });
    expect(await (await nav.responded!)?.text()).toBe("List 1");
  } finally {
    w.restore();
  }
});

test("app-origin service worker serves static /erga/* stale-while-revalidate while keeping room.js and steps.js network-first", async () => {
  const pending = new Map<string, { resolve: (r: Response) => void }>();
  const fetched: string[] = [];
  const w = runWorker(
    "https://erga.example",
    (r) => {
      fetched.push(r.url);
      return new Promise<Response>((resolve) => {
        pending.set(r.url, { resolve });
      });
    },
    {
      cached: {
        "https://erga.example/erga/erga.css": new Response("/* old css */", { status: 200 }),
        "https://erga.example/erga/fonts/literata.woff2": new Response("old-font", { status: 200 }),
        "https://erga.example/erga/room.js": new Response('import "/_erga/frame-old.js";\n', { status: 200 }),
      },
    }
  );
  try {
    await w.dispatchMessage({ type: "erga-sign-in", until: Date.now() + 30_000 });
    const paused = w.dispatchFetch({ url: "https://erga.example/erga/erga.css" });
    expect(await (await paused.responded!).text()).toBe("/* old css */");
    expect(fetched).toEqual([]);
    await w.dispatchMessage({ type: "erga-sign-in", until: 0 });
    // Cached static /erga/* answers immediately before the network fetch resolves, then updates cache in waitUntil.
    const css = w.dispatchFetch({ url: "https://erga.example/erga/erga.css" });
    const cssRes = await css.responded!;
    expect(await cssRes.text()).toBe("/* old css */");
    expect(fetched).toContain("https://erga.example/erga/erga.css");
    pending.get("https://erga.example/erga/erga.css")!.resolve(new Response("/* new css */", { status: 200 }));
    await Promise.all(css.waited);
    expect(await w.stored.get("https://erga.example/erga/erga.css")!.clone().text()).toBe("/* new css */");

    // Fonts follow the same stale-while-revalidate path without blocking on the 302 redirect round trip.
    const font = w.dispatchFetch({ url: "https://erga.example/erga/fonts/literata.woff2" });
    expect(await (await font.responded!).text()).toBe("old-font");
    pending.get("https://erga.example/erga/fonts/literata.woff2")!.resolve(new Response("new-font", { status: 200 }));
    await Promise.all(font.waited);
    expect(await w.stored.get("https://erga.example/erga/fonts/literata.woff2")!.clone().text()).toBe("new-font");

    // Dynamic libraries (/erga/room.js) stay network-first so a deploy never boots a stale frame chunk.
    const room = w.dispatchFetch({ url: "https://erga.example/erga/room.js" });
    let roomSettled = false;
    const roomDone = room.responded!.then((r) => {
      roomSettled = true;
      return r;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(roomSettled).toBe(false);
    pending.get("https://erga.example/erga/room.js")!.resolve(new Response('import "/_erga/frame-new.js";\n', { status: 200 }));
    expect(await (await roomDone).text()).toBe('import "/_erga/frame-new.js";\n');
    await Promise.all(room.waited);
  } finally {
    w.restore();
  }
});

test("textIn gives back the text a served page was made from, if its digest is the page's", () => {
  const head = `<script data-erga>window.c={"prefix":"/d/1/","src":"x"}</script>`;
  for (const text of [
    "<!doctype html><html><head><title>A</title></head><body>Hi</body></html>",
    "<!doctype html><p>No head</p>",
    "<p>Bare</p>",
  ])
    expect(textIn(pageOf(text, head), sourceDigest(text))).toBe(text);
  const text = "<html><body>Only html</body></html>";
  expect(textIn(pageOf(text, head), sourceDigest(text)), "Erga's own <head> goes too").toBe(text);
  expect(textIn(pageOf(text, head), sourceDigest(text + " ")), "another text's digest").toBeNull();
  expect(textIn(text, sourceDigest(text)), "a page Erga didn't make").toBeNull();
});
