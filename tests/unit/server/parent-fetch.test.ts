// Parent-fetch frames (Phase 1): server setting, public loader & SW routes, /d/<id>/files/<path> auth/headers/Range/PDF/Vary,
// narrow comments shell bridge, app-origin offline-sw caching of /d/<id>/files/*, pages-origin parent-fetch-sw offline
// LOADER_CACHE + /_erga/* relay + chunked MessagePort streaming with backpressure/cancel + deploy activate re-handshake,
// and ShellRoom binary Yjs relay.

import { expect, test } from "bun:test";
import { app } from "../../../server/app.ts";
import { respond } from "../../../server/http.ts";
import { signedOutAt } from "../../../server/identity/caller.ts";
import { afterSignOut } from "../../../server/identity/domain-pass.ts";
import { gated } from "../../../server/identity/index.ts";
import { useAssets } from "../../../server/pages/index.ts";
import { SETTINGS } from "../../../server/directory/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { ShellRoom } from "../../../client/shell/shell-room.ts";
import { decodeFromPage } from "../../../contracts/page/messages.ts";
import { makeCommentBridge } from "../../../page-runtime/room/port-socket.ts";
import offlineWorker from "../../../client/inline/offline-sw.ts";
import parentFetchWorker from "../../../client/inline/parent-fetch-sw.ts";
import viewerFrames from "../../../client/inline/viewer-frames.ts";
import { keptAddress, LOADER_CACHE, OFFLINE_CACHE, PAGE_HEADER, PF_HEADER } from "../../../shared/offline.ts";

const MANIFEST = {
  files: {
    "page.js": "/_erga/page.js",
    "viewer.js": "/_erga/viewer.js",
    "frame.js": "/_erga/frame.js",
    "text.js": "/_erga/text.js",
    "steps.js": "/_erga/steps.js",
    "tools.js": "/_erga/tools.js",
    "clipboard.js": "/_erga/clipboard.js",
    "settings.js": "/_erga/settings.js",
    "pages-tree.js": "/_erga/pages-tree.js",
    "agent.js": "/_erga/agent.js",
    "admin.js": "/_erga/admin.js",
    "live.js": "/_erga/live.js",
    "style.css": "/_erga/style.css",
    "admin.css": "/_erga/admin.css",
    "inter.css": "/_erga/inter.css",
    "editor.html": "/_erga/editor.html",
  },
  deps: { "page.js": [], "viewer.js": [], "frame.js": [], "text.js": [], "tools.js": [] },
  frame: [],
  integrity: {},
  fonts: { css: "", preload: "" },
  shell: { style: "", body: "" },
  shared: {},
  bridge: { file: "/_erga/bridge.js", version: "1", sha256: "a", size: 1 },
};

function makePlatform(opts: {
  parentFetch: boolean;
  role?: "owner" | "viewer" | null;
  session?: Session | null;
  publicDoc?: boolean;
  shared?: string | null;
}) {
  useAssets(MANIFEST);
  const files: Record<string, { body: string | Uint8Array; type: string }> = {
    "/doc/index.html": {
      body: "<!doctype html><html><head><title>Doc</title></head><body><h1>Hello</h1></body></html>",
      type: "text/html; charset=utf-8",
    },
    "/doc/style.css": { body: "h1 { color: teal; }", type: "text/css; charset=utf-8" },
    "/doc/sample.pdf": { body: new TextEncoder().encode("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n"), type: "application/pdf" },
  };
  const docRow = {
    id: "abcd1234",
    owner: "ada",
    slug: "notes",
    title: "Notes",
    titleSet: true,
    slugSet: true,
    created: 1,
    modified: 1,
    expires: null,
    pages: 1,
    scratch: false,
  };
  return {
    secret: "test-secret-parent-fetch-1234567890",
    pagesDomain: () => "erga-pages.example",
    pagesShared: () => opts.shared ?? null,
    dev: () => false,
    deploy: { app: "erga.example", domains: [], version: "test", deployer: null },
    signIn: { mode: "oauth", at: "inside", apps: {}, origins: {}, devLogin: null, encryptionKey: null },
    sessionOf: async () => opts.session ?? null,
    assets: async () => new Response("asset", { status: 200 }),
    edge: { cache: null, background: () => {}, siteRecheckMs: 5000 },
    directory: {
      config: {
        get: async (k: string) => (k == "parent_fetch_frames" ? opts.parentFetch : k == "feedback"),
      },
      users: { isAdmin: async () => false, allowed: async () => true },
      get: async (id: string) => (id == "abcd1234" ? docRow : null),
      route: async (id: string) => (id == "abcd1234" ? { id: docRow.id, owner: docRow.owner } : null),
      access: async () => opts.role ?? null,
      isPublic: async () => !!opts.publicDoc,
      activity: { add: async () => {} },
    },
    docs: {
      view: async () => ({ role: "viewer", name: null, ver: "v1", file: "index.html", canonical: "", shares: 0 }),
      fetch: async (_doc: unknown, req: Request) => {
        const u = new URL(req.url);
        if (u.pathname == "/doc/blog") return new Response(null, { status: 302, headers: { Location: "blog/index.html" } });
        const f = files[u.pathname];
        if (!f) return new Response("Not found", { status: 404 });
        const bytes = typeof f.body == "string" ? new TextEncoder().encode(f.body) : f.body;
        const range = req.headers.get("range");
        if (range == "bytes=0-7") {
          return new Response(bytes.slice(0, 8), {
            status: 206,
            headers: {
              "Content-Type": f.type,
              "Content-Range": `bytes 0-7/${bytes.length}`,
              "Accept-Ranges": "bytes",
              "Content-Length": "8",
            },
          });
        }
        return new Response(bytes.slice(), { status: 200, headers: { "Content-Type": f.type, ETag: '"e1"', "Accept-Ranges": "bytes" } });
      },
    },
  } as unknown as Platform;
}

async function waitFor(ok: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 50 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 5));
}

test("parent_fetch_frames setting defaults to false", () => {
  expect(SETTINGS.parent_fetch_frames.default).toBe(false);
  expect(SETTINGS.parent_fetch_frames.parse(true)).toBe(true);
  expect(SETTINGS.parent_fetch_frames.parse(false)).toBe(false);
});

test("pages origin serves identical public loader for all navigations, 403 for direct files and rogue SW scripts", async () => {
  const p = makePlatform({ parentFetch: true });
  const Effect = await import("effect/Effect");
  const run = (url: string, headers: Record<string, string> = {}) =>
    respond(
      app(() => Effect.succeed(null)),
      new Request(url, { headers }),
      p
    );

  const doc1 = await run("https://abcd1234-ada.erga-pages.example/ada/notes/index.html", {
    "Sec-Fetch-Dest": "iframe",
    "Sec-Fetch-Mode": "navigate",
  });
  const doc2 = await run("https://zzzz9999-bob.erga-pages.example/bob/secret/private.html", {
    "Sec-Fetch-Dest": "iframe",
    "Sec-Fetch-Mode": "navigate",
  });
  const tab = await run("https://abcd1234-ada.erga-pages.example/ada/notes/index.html", {
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
  });
  expect([doc1.status, doc2.status, tab.status]).toEqual([200, 200, 200]);
  const [b1, b2, b3] = await Promise.all([doc1.text(), doc2.text(), tab.text()]);
  expect(b1).toBe(b2);
  expect(b1).toBe(b3);
  expect(b1).not.toContain("Hello");
  expect(doc1.headers.get("set-cookie")).toBeNull();
  expect(doc1.headers.get("content-security-policy")).toContain("frame-ancestors https://erga.example");
  expect(doc1.headers.get("vary")).toBe("Sec-Fetch-Mode, Sec-Fetch-Dest, Service-Worker");

  const css = await run("https://abcd1234-ada.erga-pages.example/ada/notes/style.css", { "Sec-Fetch-Dest": "style" });
  const raw = await run("https://abcd1234-ada.erga-pages.example/ada/notes/index.html");
  expect([css.status, raw.status]).toEqual([403, 403]);
  expect(css.headers.get("vary")).toBe("Sec-Fetch-Mode, Sec-Fetch-Dest, Service-Worker");

  const sw = await run("https://abcd1234-ada.erga-pages.example/erga-sw.js", { "Service-Worker": "script" });
  const appSw = await run("https://erga.example/erga-sw.js", { "Service-Worker": "script" });
  const rogue = await run("https://abcd1234-ada.erga-pages.example/ada/notes/evil-sw.js", { "Service-Worker": "script" });
  const rogueCase = await run("https://abcd1234-ada.erga-pages.example/erga-clear", { "Service-Worker": "Script" });
  const rogueApp = await run("https://erga.example/documents", { "Service-Worker": "script" });
  const rogue404 = await run("https://erga.example/no-such-route.js", { "Service-Worker": "script" });
  const rogueCustom = await run("https://blog.custom.example/erga-sw.js", { "Service-Worker": "script" });
  const roguePost = await respond(
    app(() => Effect.succeed(null)),
    new Request("https://erga.example/erga-sw.js", { method: "POST", headers: { "Service-Worker": "script" } }),
    p
  );
  expect([
    sw.status,
    appSw.status,
    rogue.status,
    rogueCase.status,
    rogueApp.status,
    rogue404.status,
    rogueCustom.status,
    roguePost.status,
  ]).toEqual([200, 200, 403, 403, 403, 403, 403, 403]);
  expect(sw.headers.get("content-type")).toContain("text/javascript");
  expect(sw.headers.get("service-worker-allowed")).toBe("/");
  expect(sw.headers.get("vary")).toBe("Service-Worker");
  // AWS CloudFront Function single-file cap (10,240 B): JSON-escaped loader HTML + SW JS must leave room for edge routing & headers.
  const swText = await sw.text();
  expect(Buffer.byteLength(b1) + Buffer.byteLength(swText)).toBeLessThanOrEqual(9200);
  expect(Buffer.byteLength(JSON.stringify(b1)) + Buffer.byteLength(JSON.stringify(swText))).toBeLessThanOrEqual(9400);
});

test("GET /d/<id>/files/<path> enforces setting, headers, Vary, auth, sandbox CSP, worker flag, Range, PDF, and redirects", async () => {
  const Effect = await import("effect/Effect");
  const run = (p: Platform, url: string, headers: Record<string, string> = {}) =>
    respond(
      app(() => Effect.succeed(null)),
      new Request(url, { headers }),
      p
    );

  const ada: Session = { login: "ada", name: "Ada" };
  const pf = makePlatform({ parentFetch: true, role: "owner", session: ada });
  const pfShared = makePlatform({ parentFetch: true, role: "owner", session: ada, shared: "pages.erga.example" });
  const off = makePlatform({ parentFetch: false, role: "owner", session: ada });
  const offView = makePlatform({
    parentFetch: false,
    role: "owner",
    session: { login: "ada", name: "Ada", view: true, onlyDoc: "abcd1234" },
  });

  // Off by default -> 404, except internal server view session (worker/render.ts).
  expect((await run(off, "https://erga.example/d/abcd1234/files/index.html", { "X-Erga-Parent-Fetch": "1" })).status).toBe(404);
  expect(
    (await run(offView, "https://erga.example/d/abcd1234/files/index.html", { "X-Erga-Parent-Fetch": "1", "X-Erga-Page": "1" })).status
  ).toBe(200);

  // Missing custom header, direct document navigation, or Service-Worker: script -> 403.
  expect((await run(pf, "https://erga.example/d/abcd1234/files/index.html")).status).toBe(403);
  expect(
    (
      await run(pf, "https://erga.example/d/abcd1234/files/index.html", {
        "X-Erga-Parent-Fetch": "1",
        "Sec-Fetch-Dest": "document",
      })
    ).status
  ).toBe(403);
  expect(
    (
      await run(pf, "https://erga.example/d/abcd1234/files/sw.js", {
        "X-Erga-Parent-Fetch": "1",
        "Service-Worker": "Script",
      })
    ).status
  ).toBe(403);

  // Unshared signed-in user -> 403; signed-out private doc -> 401.
  const unshared = makePlatform({ parentFetch: true, role: null, session: { login: "bob", name: "Bob" } });
  expect((await run(unshared, "https://erga.example/d/abcd1234/files/index.html", { "X-Erga-Parent-Fetch": "1" })).status).toBe(403);
  const anon = makePlatform({ parentFetch: true, role: null, session: null, publicDoc: false });
  expect((await run(anon, "https://erga.example/d/abcd1234/files/index.html", { "X-Erga-Parent-Fetch": "1" })).status).toBe(401);

  // HTML page with X-Erga-Page: 1 wraps with readerPage (parentFetch: true, worker: true on dedicated origin), Vary, CSP: sandbox, X-Erga-Frame-CSP.
  const pageRes = await run(pf, "https://erga.example/d/abcd1234/files/index.html", {
    "X-Erga-Parent-Fetch": "1",
    "X-Erga-Page": "1",
    "Sec-Fetch-Site": "same-origin",
  });
  expect(pageRes.status).toBe(200);
  expect(pageRes.headers.get("content-security-policy")).toContain("sandbox");
  expect(pageRes.headers.get("x-erga-frame-csp")).toBe("frame-ancestors https://erga.example");
  expect(pageRes.headers.get("vary")).toBe(
    "X-Erga-Parent-Fetch, X-Erga-Page, Range, Cookie, Authorization, Sec-Fetch-Site, Sec-Fetch-Dest, Service-Worker"
  );
  const html = await pageRes.text();
  expect(html).toContain('"parentFetch":true');
  expect(html).toContain('"worker":true');
  expect(html).toContain("<h1>Hello</h1>");

  // Shared pages host disables offline replica persistence (worker: false).
  const sharedRes = await run(pfShared, "https://erga.example/d/abcd1234/files/index.html", {
    "X-Erga-Parent-Fetch": "1",
    "X-Erga-Page": "1",
  });
  expect(await sharedRes.text()).toContain('"worker":false');

  // Range request on PDF -> 206 Partial Content + Content-Range + inline + Vary.
  const pdfRange = await run(pf, "https://erga.example/d/abcd1234/files/sample.pdf", {
    "X-Erga-Parent-Fetch": "1",
    Range: "bytes=0-7",
  });
  expect(pdfRange.status).toBe(206);
  expect(pdfRange.headers.get("content-type")).toBe("application/pdf");
  expect(pdfRange.headers.get("content-disposition")).toBe("inline");
  expect(pdfRange.headers.get("content-range")).toMatch(/^bytes 0-7\//);
  expect(pdfRange.headers.get("vary")).toBe(
    "X-Erga-Parent-Fetch, X-Erga-Page, Range, Cookie, Authorization, Sec-Fetch-Site, Sec-Fetch-Dest, Service-Worker"
  );
  expect(await pdfRange.text()).toBe("%PDF-1.4");

  // Relative redirect from DO -> 204 + X-Erga-Redirect.
  const redir = await run(pf, "https://erga.example/d/abcd1234/files/blog", {
    "X-Erga-Parent-Fetch": "1",
    "X-Erga-Page": "1",
  });
  expect(redir.status).toBe(204);
  expect(redir.headers.get("x-erga-redirect")).toBe("blog/index.html");
});

test("narrow comment bridge and offline snapshot decoders reject unauthorized ops and invalid paths", async () => {
  expect(decodeFromPage({ type: "erga-comment-op", id: 1, op: "list" })).toEqual({ type: "erga-comment-op", id: 1, op: "list" });
  expect(decodeFromPage({ type: "erga-comment-op", id: 2, op: "resolve", thread: "th_1" })).toEqual({
    type: "erga-comment-op",
    id: 2,
    op: "resolve",
    thread: "th_1",
  });
  expect(decodeFromPage({ type: "erga-comment-op", id: 3, op: "reopen", thread: "th_1" })).toEqual({
    type: "erga-comment-op",
    id: 3,
    op: "reopen",
    thread: "th_1",
  });
  // Write actions (add, reply, edit, delete) and malformed threads are never bridged from the frame.
  expect(decodeFromPage({ type: "erga-comment-op", id: 4, op: "add", body: "hi" })).toBeNull();
  expect(decodeFromPage({ type: "erga-comment-op", id: 5, op: "reply", thread: "th_1", body: "hi" })).toBeNull();
  expect(decodeFromPage({ type: "erga-comment-op", id: 6, op: "edit", thread: "th_1", body: "hi" })).toBeNull();
  expect(decodeFromPage({ type: "erga-comment-op", id: 7, op: "resolve", thread: "" })).toBeNull();
  expect(decodeFromPage({ type: "erga-comment-op", id: 8, op: "resolve", thread: "x".repeat(201) })).toBeNull();

  // Offline snapshot message validates path and size.
  expect(decodeFromPage({ type: "erga-keep-page", id: 1, path: "index.html", text: "<p>hi</p>" })).toEqual({
    type: "erga-keep-page",
    id: 1,
    path: "index.html",
    text: "<p>hi</p>",
  });
  expect(decodeFromPage({ type: "erga-keep-page", id: 2, path: "../secret.html", text: "<p>hi</p>" })).toBeNull();
  expect(decodeFromPage({ type: "erga-keep-page", id: 3, path: "index.html", text: "a".repeat(2_000_001) })).toBeNull();

  // makeCommentBridge forwards only list/resolve/reopen to parent and rejects write ops locally without posting.
  const posted: { msg: any; origin: string }[] = [];
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    value: {
      parent: {
        postMessage(msg: any, origin: string) {
          posted.push({ msg, origin });
        },
      },
    },
    configurable: true,
    writable: true,
  });
  try {
    const bridge = makeCommentBridge("https://erga.example");
    const listP = bridge.call("comments", {});
    expect(posted.at(-1)).toEqual({ msg: { type: "erga-comment-op", id: 1, op: "list" }, origin: "https://erga.example" });
    bridge.receive({ id: 1, ok: true, result: { threads: [] } });
    expect(await listP).toEqual({ threads: [] });

    const resP = bridge.call("comment", { action: "resolve", thread: "th_1" });
    expect(posted.at(-1)).toEqual({
      msg: { type: "erga-comment-op", id: 2, op: "resolve", thread: "th_1" },
      origin: "https://erga.example",
    });
    bridge.receive({ id: 2, ok: true, result: { ok: true } });
    expect(await resP).toEqual({ ok: true });

    await expect(bridge.call("comment", { action: "add", body: "x" })).rejects.toThrow("Unsupported comment action.");
    expect(posted.length).toBe(2);
    bridge.stop();
  } finally {
    if (prevWin) Object.defineProperty(globalThis, "window", prevWin);
    else delete (globalThis as Record<string, unknown>).window;
  }
});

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
  const w = runSw("https://erga.example", () => offlineWorker(false, false), {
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

test("parent-fetch-sw isolates documents on a shared pages host and enforces cross-origin credentials: omit", async () => {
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

    // Cross-origin subresources force credentials: "omit" and unwrap redirected non-opaque responses (Firefox);
    // cross-origin navigate and non-http(s) bypass SW.
    const xRes = await w.dispatchFetch({
      url: "https://cdn.other.example/lib.js",
      mode: "cors",
      credentials: "include",
      clientId: "win-b",
    }).responded!;
    expect(await xRes.text()).toBe("cross-ok");
    const xRedir = await w.dispatchFetch({
      url: "https://cdn.other.example/redir",
      mode: "cors",
      credentials: "include",
      clientId: "win-b",
    }).responded!;
    expect(xRedir.redirected).toBe(false);
    expect(await xRedir.text()).toBe("cross-ok");
    expect(crossCalls).toEqual([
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

  const ch1 = new MessageChannel();
  const got1: unknown[] = [];
  ch1.port2.onmessage = (e) => got1.push(e.data);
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
  ch2.port2.onmessage = (e) => got2.push(e.data);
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
    "erga-parent-fetch": "1",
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
    viewerFrames(PAGES, false);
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

test("gated() passes SSO pages-origin loader and /erga-sw.js through with zero cookies when parent_fetch_frames is on", async () => {
  const Effect = await import("effect/Effect");
  const ssoSignIn = {
    mode: "gate" as const,
    at: "inside" as const,
    sso: {
      idp: { sso: { authorize: "https://idp.example/auth", client: "c1", scope: "openid email" } },
      exchange: async () => null,
    },
    devLogin: null,
    encryptionKey: null,
  };
  const runGated = (parentFetch: boolean, req: Request) => {
    const p = { ...makePlatform({ parentFetch }), signIn: ssoSignIn } as unknown as Platform;
    return gated(p, req, (r) =>
      respond(
        app(() => Effect.succeed(null)),
        r,
        p
      )
    );
  };
  const navReq = () =>
    new Request("https://abcd1234-ada.erga-pages.example/ada/notes/index.html", {
      headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" },
    });
  const loader = await runGated(true, navReq());
  const sw = await runGated(
    true,
    new Request("https://abcd1234-ada.erga-pages.example/erga-sw.js", { headers: { "Service-Worker": "script" } })
  );
  const direct = await runGated(
    true,
    new Request("https://abcd1234-ada.erga-pages.example/ada/notes/style.css", { headers: { "Sec-Fetch-Dest": "style" } })
  );
  const legacy = await runGated(false, navReq());
  expect([loader.status, sw.status, direct.status, legacy.status]).toEqual([200, 200, 403, 200]);
  expect(loader.headers.getSetCookie()).toEqual([]);
  expect(sw.headers.getSetCookie()).toEqual([]);
  expect(direct.headers.getSetCookie()).toEqual([]);
  expect(await loader.text()).toContain("erga-pf-boot");
  expect(await legacy.text()).toContain("/_edge/vouch");
  expect(legacy.headers.getSetCookie().length).toBeGreaterThan(0);
});

test("sign-out behind a gate skips accept.<pages> when parent_fetch_frames is enabled", async () => {
  const Effect = await import("effect/Effect");
  const url = new URL("https://erga.example/auth/logout");
  const gatePlatform = {
    pagesDomain: () => "erga-pages.example",
    signIn: { mode: "gate" as const, at: "front" as const, key: "k", devLogin: null, encryptionKey: null },
  };
  expect(signedOutAt(gatePlatform, url, false)).toBe("https://accept.erga-pages.example/_edge/sign-out");
  expect(signedOutAt(gatePlatform, url, true)).toBe("/auth/signed-out?end");
  const baseP = {
    ...makePlatform({ parentFetch: true }),
    signIn: gatePlatform.signIn,
    pagesDomain: () => "erga-pages.example",
  } as unknown as Platform;
  expect(afterSignOut(baseP, url, false)).toBe("https://accept.erga-pages.example/_edge/sign-out");
  expect(afterSignOut(baseP, url, true)).toBe("/auth/signed-out?end");

  const runLogout = async (parentFetch: boolean) => {
    const p = {
      ...makePlatform({ parentFetch }),
      signIn: gatePlatform.signIn,
      pagesDomain: () => "erga-pages.example",
    };
    const res = await respond(
      app(() => Effect.succeed(null)),
      new Request("https://erga.example/auth/logout", { headers: { "sec-fetch-site": "same-origin" } }),
      p as unknown as Platform
    );
    return await res.text();
  };

  const pfHtml = await runLogout(true);
  expect(pfHtml).toContain('"/auth/signed-out?end"');
  expect(pfHtml).not.toContain("accept.erga-pages.example");

  const cookieHtml = await runLogout(false);
  expect(cookieHtml).toContain("https://accept.erga-pages.example/_edge/sign-out");

  // Custom-domain sign-out chain also skips accept.<pages> when parent_fetch_frames is enabled.
  const runDomainSignOut = async (parentFetch: boolean) => {
    const p = {
      ...makePlatform({ parentFetch }),
      signIn: gatePlatform.signIn,
      pagesDomain: () => "erga-pages.example",
      deploy: { app: "erga.example", domains: ["site.example"] },
    };
    const res = await respond(
      app(() => Effect.succeed(null)),
      new Request("https://site.example/_erga/sign-out"),
      p as unknown as Platform
    );
    return res.headers.get("location");
  };
  expect(await runDomainSignOut(true)).toBe("https://erga.example/auth/signed-out?end");
  expect(await runDomainSignOut(false)).toBe("https://accept.erga-pages.example/_edge/sign-out");
});
