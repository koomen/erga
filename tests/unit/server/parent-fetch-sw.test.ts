// Parent-fetch frames (client & SW unit tests): app-origin offline-sw caching of /d/<id>/files/*,
// pages-origin parent-fetch-sw offline LOADER_CACHE + /_erga/* relay + chunked MessagePort streaming +
// shared-host isolation + cross-origin credentials enforcement, ShellRoom binary Yjs relay, and viewerFrames streaming.

import { expect, test } from "bun:test";
import { ShellRoom } from "../../../client/shell/shell-room.ts";
import offlineWorker from "../../../client/inline/offline-sw.ts";
import parentFetchWorker from "../../../client/inline/parent-fetch-sw.ts";
import viewerFrames from "../../../client/inline/viewer-frames.ts";
import { keepOffline } from "../../../shared/browser/offline.ts";
import { keptAddress, LOADER_CACHE, OFFLINE_CACHE, PAGE_HEADER, PF_HEADER } from "../../../shared/offline.ts";

async function waitFor(ok: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 50 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 5));
}

/** Runs a service worker entrypoint in a stubbed SW global with in-memory CacheStorage + WindowClients. */
function runSw(
  origin: string,
  start: () => void,
  opts: {
    fetcher: (r: Request, init?: RequestInit) => Promise<Response>;
    onLine?: boolean;
    clients?: { id: string; url?: string; posted: unknown[] }[];
  }
) {
  const listeners = new Map<string, ((e: any) => void)[]>();
  const store = new Map<string, Map<string, Response>>();
  const keys = ["self", "location", "fetch", "caches", "navigator"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  let online = opts.onLine ?? true;
  const clients = opts.clients ?? [];
  const swSelf = {
    addEventListener(type: string, fn: (e: any) => void) {
      (listeners.get(type) ?? (listeners.set(type, []), listeners.get(type)!)).push(fn);
    },
    skipWaiting: async () => {},
    clients: {
      claim: async () => {},
      get: async (id: string) => {
        const c = clients.find((x) => x.id == id);
        return c ? { id: c.id, url: c.url, postMessage: (m: unknown) => c.posted.push(m) } : undefined;
      },
      matchAll: async () => clients.map((c) => ({ id: c.id, url: c.url, postMessage: (m: unknown) => c.posted.push(m) })),
    },
  };
  Object.defineProperty(globalThis, "self", { value: swSelf, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: new URL(origin), configurable: true, writable: true });
  Object.defineProperty(globalThis, "fetch", {
    value: (input: RequestInfo | URL, init?: RequestInit) =>
      opts.fetcher(
        typeof input == "object" && input != null && "url" in input && !(input instanceof URL)
          ? (input as Request)
          : new Request(new URL(String(input), origin), init),
        init
      ),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "caches", {
    value: {
      open: async (name: string) => {
        let m = store.get(name);
        if (!m) store.set(name, (m = new Map()));
        return {
          put: async (k: string | Request, res: Response) => {
            m!.set(typeof k == "string" ? new URL(k, origin).href : k.url, res.clone());
          },
          match: async (k: string | Request) => m!.get(typeof k == "string" ? new URL(k, origin).href : k.url)?.clone(),
          keys: async () => [...m!.keys()].map((u) => new Request(u)),
          delete: async (k: string | Request) => m!.delete(typeof k == "string" ? new URL(k, origin).href : k.url),
        };
      },
      match: async (k: string | Request, o?: { cacheName?: string }) => {
        const url = typeof k == "string" ? new URL(k, origin).href : k.url;
        if (o?.cacheName) return store.get(o.cacheName)?.get(url)?.clone();
        for (const m of store.values()) if (m.has(url)) return m.get(url)!.clone();
        return undefined;
      },
      delete: async (name: string) => store.delete(name),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: {
      get onLine() {
        return online;
      },
    },
    configurable: true,
    writable: true,
  });
  start();
  const fire = async (type: string, extra: Record<string, unknown> = {}) => {
    const waited: Promise<unknown>[] = [];
    for (const fn of listeners.get(type) ?? []) fn({ ...extra, waitUntil: (p: Promise<unknown>) => waited.push(p) });
    await Promise.all(waited);
  };
  const dispatchFetch = (
    req: Omit<Partial<Request>, "headers"> & { url: string; headers?: HeadersInit; clientId?: string; resultingClientId?: string }
  ) => {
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
    let responded = null as Promise<Response> | Response | null;
    const waited: Promise<unknown>[] = [];
    for (const fn of listeners.get("fetch") ?? [])
      fn({
        request: fakeReq,
        clientId: req.clientId ?? "",
        resultingClientId: req.resultingClientId ?? "",
        respondWith(p: Promise<Response> | Response) {
          responded = p;
        },
        waitUntil(p: Promise<unknown>) {
          waited.push(p);
        },
      });
    return { responded: responded as Promise<Response> | Response | null, waited };
  };
  return {
    store,
    fire,
    dispatchFetch,
    setOnline: (v: boolean) => {
      online = v;
    },
    restore: () => {
      for (const k of keys) {
        const desc = saved[k];
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

test("app-origin offline-sw caches parent-fetch /d/<id>/files/* cleanly (page vs raw separated) and serves offline", async () => {
  let failNet = false;
  const pageUrl = "https://erga.example/d/abcd1234/files/index.html";
  const cssUrl = "https://erga.example/d/abcd1234/files/style.css";
  const w = runSw("https://erga.example", () => offlineWorker(), {
    fetcher: async (r) => {
      if (failNet) throw new TypeError("offline");
      if (r.url == pageUrl && r.headers.get(PAGE_HEADER) == "1")
        return new Response("<script data-erga></script><h1>Wrapped</h1>", {
          status: 200,
          headers: { "content-type": "text/html", "x-erga-frame-csp": "frame-ancestors https://erga.example" },
        });
      if (r.url == pageUrl) return new Response("<h1>Raw</h1>", { status: 200, headers: { "content-type": "text/html" } });
      if (r.url == cssUrl) return new Response("h1{color:teal}", { status: 200, headers: { "content-type": "text/css" } });
      return new Response("not found", { status: 404 });
    },
  });
  try {
    // Seed both wrapped page (X-Erga-Page: 1) and raw file fetch (no X-Erga-Page) via erga-keep pf list.
    await w.fire("message", {
      data: {
        type: "erga-keep",
        urls: [],
        page: null,
        pf: [
          { url: pageUrl, page: true },
          { url: pageUrl, page: false },
          { url: cssUrl, page: false },
        ],
      },
    });
    expect(w.store.get(OFFLINE_CACHE)?.has(keptAddress(pageUrl))).toBe(true);
    expect(w.store.get(OFFLINE_CACHE)?.has(pageUrl)).toBe(true);
    expect(w.store.get(OFFLINE_CACHE)?.has(cssUrl)).toBe(true);

    // Offline: wrapped page returns wrapped HTML (without erga-offline injection); raw fetch returns raw HTML.
    failNet = true;
    w.setOnline(false);
    const wrappedRes = await w.dispatchFetch({ url: pageUrl, headers: { [PF_HEADER]: "1", [PAGE_HEADER]: "1" } }).responded!;
    const wrappedHtml = await wrappedRes.text();
    expect(wrappedHtml).toContain("<h1>Wrapped</h1>");
    expect(wrappedHtml).not.toContain('name="erga-offline"');
    expect(wrappedRes.headers.get("x-erga-frame-csp")).toBe("frame-ancestors https://erga.example");

    const rawRes = await w.dispatchFetch({ url: pageUrl, headers: { [PF_HEADER]: "1" } }).responded!;
    expect(await rawRes.text()).toBe("<h1>Raw</h1>");

    const cssRes = await w.dispatchFetch({ url: cssUrl, headers: { [PF_HEADER]: "1" } }).responded!;
    expect(await cssRes.text()).toBe("h1{color:teal}");

    // Requests to /d/<id>/files/* WITHOUT X-Erga-Parent-Fetch: 1 are never served from OFFLINE_CACHE (navigation or subresource).
    expect(w.dispatchFetch({ url: pageUrl, mode: "navigate", destination: "document" }).responded).toBeNull();
    expect(w.dispatchFetch({ url: cssUrl }).responded).toBeNull();
  } finally {
    w.restore();
  }
});

test("parent-fetch-sw caches /erga-loader offline, broadcasts need-port on activate, relays /_erga/*, and streams large files with cancel", async () => {
  let failNet = false;
  const win = { id: "client-1", posted: [] as unknown[] };
  const w = runSw("https://abcd1234-ada.erga-pages.example", parentFetchWorker, {
    clients: [win],
    fetcher: async (r) => {
      if (failNet) throw new TypeError("offline");
      if (new URL(r.url).pathname == "/erga-loader")
        return new Response("<!doctype html><title>Loader</title>", { status: 200, headers: { "content-type": "text/html" } });
      return new Response("unexpected", { status: 500 });
    },
  });
  try {
    // 1. Install caches /erga-loader in LOADER_CACHE; activate broadcasts erga-pf-need-port for deploy handoff.
    await w.fire("install");
    expect(w.store.get(LOADER_CACHE)?.has("https://abcd1234-ada.erga-pages.example/erga-loader")).toBe(true);
    await w.fire("activate");
    expect(win.posted).toEqual([{ type: "erga-pf-need-port" }]);

    // 2. Offline cold navigation (0 ports) serves /erga-loader from LOADER_CACHE without hitting network.
    failNet = true;
    w.setOnline(false);
    const cold = await w.dispatchFetch({
      url: "https://abcd1234-ada.erga-pages.example/ada/notes/index.html",
      mode: "navigate",
      destination: "iframe",
    }).responded!;
    expect(cold.status).toBe(200);
    expect(await cold.text()).toContain("<title>Loader</title>");

    // 3. Bind a port via message -> relay /_erga/* and streamed large file (head + chunks + pull + end) + cancel.
    const ch = new MessageChannel();
    const ack = new MessageChannel();
    const acked = new Promise<unknown>((r) => {
      ack.port1.onmessage = (e) => r(e.data);
    });
    const shellMsgs: any[] = [];
    let cancelledId: number | null = null;
    let pulls = 0;
    ch.port1.onmessage = (ev) => {
      const m = ev.data;
      shellMsgs.push(m);
      if (m.type == "erga-pf-pull") {
        pulls++;
        return;
      }
      if (m.type == "erga-pf-cancel") {
        cancelledId = m.id;
        return;
      }
      if (m.type != "erga-pf-fetch") return;
      ch.port1.postMessage({ type: "erga-pf-ack", id: m.id });
      if (m.path == "/_erga/frame-abc.js") {
        const body = new TextEncoder().encode("export const ok=1;").buffer;
        ch.port1.postMessage({ id: m.id, status: 200, statusText: "OK", headers: [["content-type", "text/javascript"]], body }, [body]);
        return;
      }
      if (m.path == "/ada/notes/big.bin") {
        ch.port1.postMessage({
          type: "erga-pf-head",
          id: m.id,
          status: 206,
          statusText: "Partial Content",
          headers: [
            ["content-type", "application/octet-stream"],
            ["content-range", "bytes 0-5/10"],
          ],
        });
        const c1 = new Uint8Array([1, 2, 3]).buffer;
        const c2 = new Uint8Array([4, 5, 6]).buffer;
        ch.port1.postMessage({ type: "erga-pf-chunk", id: m.id, data: c1 }, [c1]);
        ch.port1.postMessage({ type: "erga-pf-chunk", id: m.id, data: c2 }, [c2]);
        ch.port1.postMessage({ type: "erga-pf-end", id: m.id });
        return;
      }
      if (m.path == "/ada/notes/cancel.bin") {
        ch.port1.postMessage({
          type: "erga-pf-head",
          id: m.id,
          status: 200,
          statusText: "OK",
          headers: [["content-type", "application/octet-stream"]],
        });
      }
    };
    await w.fire("message", { data: { type: "erga-pf-port" }, ports: [ch.port2, ack.port2], source: { id: "client-1" } });
    expect(await acked).toBe("ok");

    // Runtime /_erga/* asset relays over port (works offline!).
    const assetRes = await w.dispatchFetch({
      url: "https://abcd1234-ada.erga-pages.example/_erga/frame-abc.js",
      clientId: "client-1",
    }).responded!;
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toBe("export const ok=1;");

    // Streamed 206 Range response reassembles chunks in exact order and emits erga-pf-pull.
    const bigRes = await w.dispatchFetch({
      url: "https://abcd1234-ada.erga-pages.example/ada/notes/big.bin",
      headers: { range: "bytes=0-5" },
      clientId: "client-1",
    }).responded!;
    expect(bigRes.status).toBe(206);
    expect(bigRes.headers.get("content-range")).toBe("bytes 0-5/10");
    expect(new Uint8Array(await bigRes.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));
    await waitFor(() => pulls > 0);
    expect(pulls).toBeGreaterThan(0);

    // Cancelling a stream notifies shell via erga-pf-cancel.
    const cancelRes = await w.dispatchFetch({
      url: "https://abcd1234-ada.erga-pages.example/ada/notes/cancel.bin",
      clientId: "client-1",
    }).responded!;
    await cancelRes.body!.cancel();
    await waitFor(() => cancelledId != null);
    expect(cancelledId).not.toBeNull();

    // Sign-out clear drops port (sending erga-pf-bye) and deletes LOADER_CACHE.
    await w.fire("message", { data: { type: "erga-pf-clear" } });
    await waitFor(() => shellMsgs.some((m) => m?.type == "erga-pf-bye"));
    expect(shellMsgs.some((m) => m?.type == "erga-pf-bye")).toBe(true);
    expect(w.store.has(LOADER_CACHE)).toBe(false);
    ch.port1.close();
    ack.port1.close();
  } finally {
    w.restore();
  }
});

test("parent-fetch-sw does not refetch /erga-loader on warm hits after install already cached it", async () => {
  let loaderFetches = 0;
  const w = runSw("https://abcd1234-ada.erga-pages.example", parentFetchWorker, {
    fetcher: async (r) => {
      if (new URL(r.url).pathname == "/erga-loader") {
        loaderFetches++;
        return new Response("<!doctype html><title>Loader</title>", { status: 200, headers: { "content-type": "text/html" } });
      }
      return new Response("unexpected", { status: 500 });
    },
  });
  try {
    await w.fire("install");
    expect(loaderFetches).toBe(1);
    for (let i = 0; i < 2; i++) {
      const res = await w.dispatchFetch({
        url: "https://abcd1234-ada.erga-pages.example/ada/notes/index.html",
        mode: "navigate",
        destination: "iframe",
      }).responded!;
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<title>Loader</title>");
    }
    await new Promise((r) => setImmediate(r));
    // Budget: install cached /erga-loader once; warm hits in the same SW lifetime make zero extra network fetches.
    expect(loaderFetches).toBe(1);
  } finally {
    w.restore();
  }
});

test("viewerFrames.boot prefetches the initial page in parallel and consumes it once on erga-pf-fetch", async () => {
  const PAGES = "https://abcd1234-ada.erga-pages.example";
  const APP = "https://erga.example";
  const keys = ["window", "document", "location", "addEventListener", "fetch"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const listeners = new Map<string, ((e: any) => void)[]>();
  const postedToFrame: { msg: any; transfer?: Transferable[] }[] = [];
  const fakeFrame = {
    id: "frame",
    src: "",
    style: { cssText: "", opacity: "" },
    contentWindow: {
      get location(): never {
        throw new DOMException("cross-origin");
      },
      postMessage(msg: any, _origin: string, transfer?: Transferable[]) {
        postedToFrame.push({ msg, transfer });
      },
    },
    addEventListener() {},
  };
  const metas: Record<string, string> = {
    "erga-doc": "abcd1234",
    "erga-pages": `${PAGES}/ada/notes/`,
    "erga-page": "index.html",
  };
  const fetches: { url: string; headers: Record<string, string>; aborted: boolean }[] = [];
  const win: Record<string, unknown> = {};
  Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: new URL(`${APP}/ada/notes`), configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      activeElement: null,
      body: { append() {} },
      getElementById: (id: string) => (id == "frame" ? fakeFrame : null),
      querySelector: (sel: string) => {
        const m = /meta\[name="([^"]+)"\]/.exec(sel);
        return m ? { content: metas[m[1]] ?? "" } : null;
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "addEventListener", {
    value: (type: string, fn: (e: any) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "fetch", {
    value: async (url: string, init?: RequestInit) => {
      const rec = { url, headers: Object.fromEntries(new Headers(init?.headers).entries()), aborted: false };
      init?.signal?.addEventListener("abort", () => {
        rec.aborted = true;
      });
      fetches.push(rec);
      return new Response(`<h1>page-${fetches.length}</h1>`, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "x-erga-frame-csp": `frame-ancestors ${APP}` },
      });
    },
    configurable: true,
    writable: true,
  });

  try {
    viewerFrames(PAGES);
    const framesApi = win.ergaFrames as {
      boot: (url: string) => void;
      pfFetched: { url: string; page: boolean }[];
    };
    // 1. boot() fires the first page fetch immediately, before the iframe loader or SW even speaks.
    framesApi.boot(`${PAGES}/ada/notes/index.html?erga-edit`);
    expect(fetches.length).toBe(1);
    expect(fetches[0].url).toBe(`${APP}/d/abcd1234/files/index.html`);
    expect(fetches[0].headers[PF_HEADER]).toBe("1");
    expect(fetches[0].headers[PAGE_HEADER]).toBe("1");

    // 2. When erga-pf-fetch arrives for that page, it consumes the in-flight prefetch (total fetch budget = 1).
    for (const fn of listeners.get("message") ?? [])
      fn({ source: fakeFrame.contentWindow, origin: PAGES, data: { type: "erga-pf-ready" } });
    const port = postedToFrame[0].transfer![0] as MessagePort;
    const replies: any[] = [];
    port.onmessage = (ev) => {
      if (ev.data?.status != null) replies.push(ev.data);
    };
    port.postMessage({ type: "erga-pf-fetch", id: 1, path: "/ada/notes/index.html", search: "?erga-edit", method: "GET", navigate: true });
    await waitFor(() => replies.length == 1);
    expect(fetches.length).toBe(1);
    expect(new TextDecoder().decode(replies[0].body)).toBe("<h1>page-1</h1>");
    expect(framesApi.pfFetched).toEqual([{ url: `${APP}/d/abcd1234/files/index.html`, page: true }]);

    // 3. Single-use: a second navigation for the same page fetches fresh.
    port.postMessage({ type: "erga-pf-fetch", id: 2, path: "/ada/notes/index.html", search: "", method: "GET", navigate: true });
    await waitFor(() => replies.length == 2);
    expect(fetches.length).toBe(2);
    expect(new TextDecoder().decode(replies[1].body)).toBe("<h1>page-2</h1>");

    port.postMessage({ type: "erga-pf-bye" });
    port.close();
  } finally {
    for (const k of keys) {
      const desc = saved[k];
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
});

test("parent-fetch-sw isolates documents on a shared pages host and enforces cross-origin credentials", async () => {
  const origin = "https://shared-pages.erga.example";
  const winA = { id: "win-a", url: `${origin}/ada/doc-a/index.html`, posted: [] as unknown[] };
  const winB = { id: "win-b", url: `${origin}/ada/doc-b/index.html`, posted: [] as unknown[] };
  const crossCalls: { url: string; credentials: RequestCredentials | undefined }[] = [];
  const w = runSw(origin, parentFetchWorker, {
    clients: [winA, winB],
    fetcher: async (r, init) => {
      if (new URL(r.url).pathname == "/erga-loader")
        return new Response("<!doctype html><title>Loader</title>", { status: 200, headers: { "content-type": "text/html" } });
      crossCalls.push({ url: r.url, credentials: init?.credentials });
      const res = new Response("cross-ok", { status: 200, headers: { "x-from": "cross" } });
      if (r.url.endsWith("/redir")) Object.defineProperty(res, "redirected", { value: true });
      return res;
    },
  });
  try {
    await w.fire("install");
    const makeShell = (label: string) => {
      const ch = new MessageChannel();
      const paths: string[] = [];
      ch.port1.onmessage = (ev) => {
        const m = ev.data;
        if (m?.type != "erga-pf-fetch") return;
        paths.push(m.path);
        ch.port1.postMessage({ type: "erga-pf-ack", id: m.id });
        const body = new TextEncoder().encode(`${label}:${m.path}`).buffer;
        ch.port1.postMessage({ id: m.id, status: 200, statusText: "OK", headers: [["content-type", "text/plain"]], body }, [body]);
      };
      return { ch, paths };
    };
    const shellA = makeShell("A");
    const shellB = makeShell("B");
    await w.fire("message", { data: { type: "erga-pf-port" }, ports: [shellA.ch.port2], source: winA });
    await w.fire("message", { data: { type: "erga-pf-port" }, ports: [shellB.ch.port2], source: winB });

    // Unbound Doc C navigation gets the public loader, NEVER falling back to Doc A or Doc B's port.
    const docC = await w.dispatchFetch({ url: `${origin}/ada/doc-c/index.html`, mode: "navigate", destination: "iframe" }).responded!;
    expect(await docC.text()).toContain("<title>Loader</title>");
    expect(shellA.paths).toEqual([]);
    expect(shellB.paths).toEqual([]);

    // Subresource fetch from Doc A asking for Doc B's path is refused 403 and never touches Doc B's port.
    const crossDoc = await w.dispatchFetch({ url: `${origin}/ada/doc-b/secret.txt`, clientId: "win-a" }).responded!;
    expect(crossDoc.status).toBe(403);
    expect(shellA.paths).toEqual([]);
    expect(shellB.paths).toEqual([]);

    // Top-level tab navigation (destination: "document") bypasses the SW so the server's public loader redirects
    // into Erga's viewer, never serving raw document HTML through another tab's port.
    const topTab = w.dispatchFetch({
      url: `${origin}/ada/doc-a/index.html`,
      mode: "navigate",
      destination: "document",
    }).responded;
    expect(topTab).toBeNull();
    expect(shellA.paths).toEqual([]);

    // Navigation inside Doc A binds resultingClientId to Doc A's port so /_erga/* routes strictly to Doc A.
    const navA = await w.dispatchFetch({
      url: `${origin}/ada/doc-a/other.html`,
      mode: "navigate",
      destination: "iframe",
      resultingClientId: "win-a2",
    }).responded!;
    expect(await navA.text()).toBe("A:/ada/doc-a/other.html");
    const runtimeA = await w.dispatchFetch({ url: `${origin}/_erga/chunk.js`, clientId: "win-a2" }).responded!;
    expect(await runtimeA.text()).toBe("A:/_erga/chunk.js");
    expect(shellB.paths).toEqual([]);

    // Closing Doc A's port drops Doc A (never asking Doc B's window) while leaving Doc B intact.
    shellA.ch.port1.postMessage({ type: "erga-pf-bye" });
    await new Promise((r) => setImmediate(r));
    const navA2 = await w.dispatchFetch({ url: `${origin}/ada/doc-a/index.html`, mode: "navigate", destination: "iframe" }).responded!;
    expect(await navA2.text()).toContain("<title>Loader</title>");
    expect(winB.posted).toEqual([]);
    const navB = await w.dispatchFetch({ url: `${origin}/ada/doc-b/index.html`, mode: "navigate", destination: "iframe" }).responded!;
    expect(await navB.text()).toBe("B:/ada/doc-b/index.html");

    // Cross-origin credentialed CORS fetches are rejected with a network error (never silently downgraded to omit);
    // non-credentialed CORS and no-cors tags force credentials: "omit" and unwrap redirected non-opaque responses (Firefox).
    const xCredCors = await w.dispatchFetch({
      url: "https://erga.example/documents",
      mode: "cors",
      credentials: "include",
      clientId: "win-b",
    }).responded!;
    expect(xCredCors.type).toBe("error");
    const xImg = await w.dispatchFetch({
      url: "https://cdn.other.example/img.png",
      mode: "no-cors",
      credentials: "include",
      clientId: "win-b",
    }).responded!;
    expect(await xImg.text()).toBe("cross-ok");
    const xRes = await w.dispatchFetch({
      url: "https://cdn.other.example/lib.js",
      mode: "cors",
      credentials: "same-origin",
      clientId: "win-b",
    }).responded!;
    expect(await xRes.text()).toBe("cross-ok");
    const xRedir = await w.dispatchFetch({
      url: "https://cdn.other.example/redir",
      mode: "cors",
      credentials: "same-origin",
      clientId: "win-b",
    }).responded!;
    expect(xRedir.redirected).toBe(false);
    expect(await xRedir.text()).toBe("cross-ok");
    expect(crossCalls).toEqual([
      { url: "https://cdn.other.example/img.png", credentials: "omit" },
      { url: "https://cdn.other.example/lib.js", credentials: "omit" },
      { url: "https://cdn.other.example/redir", credentials: "omit" },
    ]);
    expect(w.dispatchFetch({ url: "https://cdn.other.example/embed", mode: "navigate" }).responded).toBeNull();
    expect(w.dispatchFetch({ url: "data:text/plain,hi" }).responded).toBeNull();

    // Case-insensitive Service-Worker: Script inside SW is refused 403.
    const swRogue = await w.dispatchFetch({
      url: `${origin}/ada/doc-b/sw.js`,
      headers: { "Service-Worker": "Script" },
      clientId: "win-b",
    }).responded!;
    expect(swRogue.status).toBe(403);

    shellA.ch.port1.close();
    shellB.ch.port1.close();
  } finally {
    w.restore();
  }
});

test("ShellRoom relay mode bridges binary Yjs frames over MessagePort and queries awareness on re-attach", async () => {
  const sent: (string | ArrayBuffer | Uint8Array)[] = [];
  let wsHandler: {
    readyState: number;
    binaryType: string;
    onopen: (() => void) | null;
    onmessage: ((e: { data: unknown }) => void) | null;
    onclose: ((e: { code: number }) => void) | null;
    onerror: (() => void) | null;
    send: (d: string | ArrayBuffer | Uint8Array) => void;
    close: () => void;
  } | null = null;

  const room = new ShellRoom({
    url: () => "ws://localhost/d/abcd1234/api/room?events=1&shell=1&relay=1&comments=1",
    relay: true,
    onEvent: () => {},
    onPresence: () => {},
    onStatus: () => {},
    createSocket: () => {
      wsHandler = {
        readyState: 0,
        binaryType: "blob",
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (d) => sent.push(d),
        close: () => {},
      };
      return wsHandler as unknown as WebSocket;
    },
  });

  wsHandler!.readyState = 1;
  wsHandler!.onopen?.();
  const syncFrame = new Uint8Array([0, 0, 1, 0]).buffer;
  const storedFrame = new Uint8Array([4, 0]).buffer;
  wsHandler!.onmessage?.({ data: syncFrame });
  wsHandler!.onmessage?.({ data: storedFrame });
  // (The socket is the frame's from its hello on: client/shell/shell-room.ts.)
  wsHandler!.onmessage?.({ data: JSON.stringify({ type: "hello", info: {}, tree: {}, epoch: "ep1" }) });

  const ch1 = new MessageChannel();
  const got1: unknown[] = [];
  // (Each port hears of the start first, none here: tests/unit/client/shell-room.test.ts.)
  ch1.port2.onmessage = (e) => e.data?.type != "start" && got1.push(e.data);
  room.attachRoomPort(ch1.port1);
  await waitFor(() => got1.length >= 3);
  expect(got1.length).toBe(3);
  expect(got1[0]).toEqual({ type: "open" });
  expect(new Uint8Array(got1[1] as ArrayBuffer)).toEqual(new Uint8Array([0, 0, 1, 0]));
  expect(new Uint8Array(got1[2] as ArrayBuffer)).toEqual(new Uint8Array([4, 0]));

  // Comments JSON event relays to frame over roomPort.
  wsHandler!.onmessage?.({ data: JSON.stringify({ type: "comments" }) });
  await waitFor(() => got1.length >= 4);
  expect(got1[3]).toEqual({ type: "text", data: JSON.stringify({ type: "comments" }) });

  // Frame sends Yjs update over port -> forwarded to WebSocket.
  const out = new Uint8Array([0, 2, 9, 9]).buffer;
  ch1.port2.postMessage(out, [out]);
  await waitFor(() => sent.some((m) => m instanceof ArrayBuffer && new Uint8Array(m)[1] == 2));
  expect(sent.some((m) => m instanceof ArrayBuffer && new Uint8Array(m)[1] == 2)).toBe(true);

  // Second port (after frame reload) gets open + cached MSG_STORED + triggers MSG_QUERY_AWARENESS (tag 3).
  const ch2 = new MessageChannel();
  const got2: unknown[] = [];
  ch2.port2.onmessage = (e) => e.data?.type != "start" && got2.push(e.data);
  room.attachRoomPort(ch2.port1);
  await waitFor(() => got2.length >= 2 && sent.some((m) => m instanceof Uint8Array && m.length == 1 && m[0] == 3));
  expect(got2[0]).toEqual({ type: "open" });
  expect(new Uint8Array(got2[1] as ArrayBuffer)).toEqual(new Uint8Array([4, 0]));
  expect(sent.some((m) => m instanceof Uint8Array && m.length == 1 && m[0] == 3)).toBe(true);

  ch1.port2.close();
  ch2.port2.close();
  room.close();
});

test("viewerFrames streams >256 KiB files over MessagePort with backpressure, aborts on cancel, and suppresses silent retry on erga-pf-boot", async () => {
  const PAGES = "https://abcd1234-ada.erga-pages.example";
  const APP = "https://erga.example";
  const keys = ["window", "document", "location", "addEventListener", "fetch"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const listeners = new Map<string, ((e: any) => void)[]>();
  const postedToFrame: { msg: any; transfer?: Transferable[] }[] = [];
  const loadHandlers: (() => void)[] = [];
  const fakeFrame = {
    id: "frame",
    style: { cssText: "", opacity: "" },
    contentWindow: {
      get location(): never {
        throw new DOMException("cross-origin");
      },
      postMessage(msg: any, _origin: string, transfer?: Transferable[]) {
        postedToFrame.push({ msg, transfer });
      },
    },
    addEventListener(type: string, fn: () => void) {
      if (type == "load") loadHandlers.push(fn);
    },
  };
  const metas: Record<string, string> = {
    "erga-doc": "abcd1234",
    "erga-pages": `${PAGES}/ada/notes/`,
    "erga-page": "index.html",
  };
  const big = new Uint8Array(600 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff;
  let aborted = false;
  const win: Record<string, unknown> = {};
  Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: new URL(`${APP}/ada/notes`), configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", {
    value: {
      activeElement: null,
      body: { append() {} },
      getElementById: (id: string) => (id == "frame" ? fakeFrame : null),
      querySelector: (sel: string) => {
        const m = /meta\[name="([^"]+)"\]/.exec(sel);
        return m ? { content: metas[m[1]] ?? "" } : null;
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "addEventListener", {
    value: (type: string, fn: (e: any) => void) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "fetch", {
    value: async (url: string, init?: RequestInit) => {
      if (url.endsWith("/files/large.bin")) {
        let off = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(ctrl) {
            if (off >= big.length) return ctrl.close();
            const end = Math.min(off + 64 * 1024, big.length);
            ctrl.enqueue(big.subarray(off, end));
            off = end;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/octet-stream", "content-length": String(big.length) },
        });
      }
      if (url.endsWith("/files/hang.bin")) {
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            // Emit >256 KiB so streaming starts, then wait for abort.
            ctrl.enqueue(new Uint8Array(300 * 1024));
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              try {
                ctrl.close();
              } catch {}
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      return new Response("not found", { status: 404 });
    },
    configurable: true,
    writable: true,
  });

  try {
    viewerFrames(PAGES);
    const emit = (data: unknown) => {
      for (const fn of listeners.get("message") ?? []) fn({ source: fakeFrame.contentWindow, origin: PAGES, data });
    };
    const framesApi = () => win.ergaFrames as { send: (m: unknown) => boolean; pfFetched?: { url: string; page: boolean }[] };
    // Loader boots -> sends erga-pf-boot; ergaFrames.send must stay blocked (not yet spoke) until real page sends erga-hello.
    emit({ type: "erga-pf-boot" });
    expect(framesApi().send({ type: "erga-mode", mode: "edit" })).toBe(false);
    expect(postedToFrame).toEqual([]);

    // Loader asks for a port -> shell transfers port2.
    emit({ type: "erga-pf-ready" });
    expect(postedToFrame.length).toBe(1);
    const port = postedToFrame[0].transfer![0] as MessagePort;
    const chunks: Uint8Array[] = [];
    let headMsg: any = null;
    let ended = false;
    port.onmessage = (ev) => {
      const d = ev.data;
      if (d?.type == "erga-pf-head") headMsg = d;
      else if (d?.type == "erga-pf-chunk") {
        chunks.push(new Uint8Array(d.data));
        port.postMessage({ type: "erga-pf-pull", id: d.id });
      } else if (d?.type == "erga-pf-end") ended = true;
    };

    // Request 600 KiB file -> streams via erga-pf-head + erga-pf-chunk + erga-pf-end and records in pfFetched.
    port.postMessage({ type: "erga-pf-fetch", id: 1, path: "/ada/notes/large.bin", method: "GET" });
    await waitFor(() => ended);
    expect(headMsg?.status).toBe(200);
    expect(chunks.length).toBeGreaterThan(1);
    const joined = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let pos = 0;
    for (const c of chunks) {
      joined.set(c, pos);
      pos += c.byteLength;
    }
    expect(joined).toEqual(big);
    expect(framesApi().pfFetched).toEqual([{ url: `${APP}/d/abcd1234/files/large.bin`, page: false }]);

    // Request hanging stream and send erga-pf-cancel -> aborts upstream fetch signal.
    let hangHead = false;
    port.onmessage = (ev) => {
      if (ev.data?.type == "erga-pf-head" && ev.data.id == 2) hangHead = true;
    };
    port.postMessage({ type: "erga-pf-fetch", id: 2, path: "/ada/notes/hang.bin", method: "GET" });
    await waitFor(() => hangHead);
    port.postMessage({ type: "erga-pf-cancel", id: 2 });
    await waitFor(() => aborted);
    expect(aborted).toBe(true);

    port.postMessage({ type: "erga-pf-bye" });
    port.close();
  } finally {
    for (const k of keys) {
      const desc = saved[k];
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
});

test("keepOffline retries transient SW registration failure and forwards late parent-fetch URLs and controllerchange", async () => {
  const keys = ["window", "document", "navigator", "performance", "indexedDB", "addEventListener"] as const;
  const saved: Record<string, PropertyDescriptor | undefined> = {};
  for (const k of keys) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);

  const posted: unknown[] = [];
  const swListeners = new Map<string, Set<() => void>>();
  let regAttempts = 0;
  let controller: object | null = null;
  const active = { postMessage: (m: unknown) => posted.push(m) };
  const pfFetched: { url: string; page: boolean }[] = [];
  const pfWatchers = new Set<(item: { url: string; page: boolean }) => void>();
  const win: Record<string, unknown> = {
    ergaFrames: {
      pfFetched,
      pfWatch: (cb: (item: { url: string; page: boolean }) => void) => pfWatchers.add(cb),
    },
  };
  const setG = (k: string, value: unknown) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  setG("window", win);
  setG("document", { readyState: "complete" });
  setG("performance", { getEntriesByType: () => [] });
  setG("indexedDB", { databases: async () => [] });
  setG("addEventListener", () => {});
  setG("navigator", {
    onLine: true,
    serviceWorker: {
      get controller() {
        return controller;
      },
      register: async () => {
        regAttempts++;
        if (regAttempts == 1) throw new TypeError("transient network error");
        return { active };
      },
      getRegistration: async () => undefined,
      ready: Promise.resolve({ active }),
      addEventListener: (type: string, fn: () => void) => {
        let s = swListeners.get(type);
        if (!s) swListeners.set(type, (s = new Set()));
        s.add(fn);
      },
    },
  });

  try {
    const ok = await keepOffline("https://app.example/ada/doc");
    expect(ok).toBe(true);
    expect(regAttempts).toBe(2);
    await waitFor(() => posted.length >= 1);

    // A parent-fetch file requested AFTER sw.ready resolved (while controller is still null) must still be forwarded.
    const lateItem = { url: "https://app.example/d/abcd1234/files/style.css", page: false };
    pfFetched.push(lateItem);
    for (const cb of pfWatchers) cb(lateItem);
    await waitFor(() =>
      posted.some(
        (m) => Array.isArray((m as { pf?: unknown[] }).pf) && (m as { pf: { url: string }[] }).pf.some((x) => x.url == lateItem.url)
      )
    );
    expect(
      posted.some(
        (m) => Array.isArray((m as { pf?: unknown[] }).pf) && (m as { pf: { url: string }[] }).pf.some((x) => x.url == lateItem.url)
      )
    ).toBe(true);

    // Same active worker on controllerchange only sends new items (zero duplicate page re-fetches).
    const beforeCtrl = posted.length;
    const ctrlItem = { url: "https://app.example/d/abcd1234/files/dot.svg", page: false };
    pfFetched.push(ctrlItem);
    controller = active;
    for (const fn of swListeners.get("controllerchange") ?? []) fn();
    await waitFor(() => posted.length > beforeCtrl);
    const last = posted[posted.length - 1] as { type?: string; page?: string; pf?: { url: string }[] };
    expect(last.type).toBe("erga-keep");
    expect(last.page).toBeUndefined();
    expect(last.pf).toEqual([ctrlItem]);
  } finally {
    for (const k of keys) {
      const desc = saved[k];
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
});
