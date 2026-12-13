// Unit tests for Q1: per-person, per-browser, version-keyed document subresource cache (DOC_FILES_CACHE) on the app
// origin — unlocked only by a live page response's X-Erga-Ver, isolated across users on a shared browser, and cleared
// on sign-out, 401/403, and room socket unshare/removal (4403/4404).

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import parentFetchWorker from "../../../client/inline/parent-fetch-sw.ts";
import viewerFrames from "../../../client/inline/viewer-frames.ts";
import { ShellRoom } from "../../../client/shell/shell-room.ts";
import { Directory } from "../../../server/directory/index.ts";
import { documentRoutes, forgetDecisions } from "../../../server/documents/index.ts";
import { respond } from "../../../server/http.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { DOC_FILES_CACHE, docFileCacheKey, SIGNED_OUT, VER_HEADER } from "../../../shared/offline.ts";
import { linkReader } from "../../helpers/link-reader";
import { memory } from "../../helpers/memory-sql";

async function waitFor(ok: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 50 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 5));
}

test("viewerFrames reuses versioned subresources per person only after live page unlocks ver, prunes on version change, clears on 403/sign-out, and isolates users on a shared browser", async () => {
  const PAGES = "https://abcd1234-ada.pages.example";
  const APP = "https://erga.example";
  const keys = ["window", "document", "location", "addEventListener", "fetch", "caches", "indexedDB"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const store = new Map<string, Map<string, Response>>();
  let signedOutMark = false;
  const openBucket = (name: string) => {
    let b = store.get(name);
    if (!b) store.set(name, (b = new Map()));
    return {
      match: async (k: string | Request) => b!.get(typeof k == "string" ? k : k.url)?.clone(),
      put: async (k: string | Request, res: Response) => {
        b!.set(typeof k == "string" ? k : k.url, res);
      },
      keys: async () => [...b!.keys()].map((u) => new Request(u)),
      delete: async (k: string | Request) => b!.delete(typeof k == "string" ? k : k.url),
    };
  };
  Object.defineProperty(globalThis, "caches", {
    value: {
      keys: async () => [...store.keys()],
      match: async (k: string | Request, opts?: { cacheName?: string }) => {
        const u = typeof k == "string" ? k : k.url;
        if (opts?.cacheName) return store.get(opts.cacheName)?.get(u)?.clone();
        for (const b of store.values()) {
          const hit = b.get(u);
          if (hit) return hit.clone();
        }
        return undefined;
      },
      open: async (name: string) => openBucket(name),
      delete: async (name: string) => store.delete(name),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "indexedDB", {
    value: { databases: async () => (signedOutMark ? [{ name: SIGNED_OUT }] : []) },
    configurable: true,
    writable: true,
  });

  const fetches: { url: string; headers: Record<string, string> }[] = [];
  let pageVer: string | null = "v1";
  let pageStatus = 200;
  let cssBody = "body{color:teal}";
  let cssVer = "v1";
  Object.defineProperty(globalThis, "fetch", {
    value: async (url: string, init?: RequestInit) => {
      fetches.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      if (url.endsWith("/files/index.html")) {
        if (pageStatus != 200) return new Response("Not allowed", { status: pageStatus });
        return new Response("<h1>Doc</h1>", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "x-erga-frame-csp": `frame-ancestors ${APP}`,
            ...(pageVer ? { [VER_HEADER]: pageVer } : {}),
          },
        });
      }
      if (url.endsWith("/files/style.css")) {
        return new Response(cssBody, {
          status: 200,
          headers: {
            "content-type": "text/css; charset=utf-8",
            "x-erga-frame-csp": `frame-ancestors ${APP}`,
            [VER_HEADER]: cssVer,
          },
        });
      }
      return new Response("not found", { status: 404 });
    },
    configurable: true,
    writable: true,
  });

  const mountTab = (person: string) => {
    const listeners = new Map<string, ((e: any) => void)[]>();
    const posted: { msg: any; transfer?: Transferable[] }[] = [];
    const fakeFrame = {
      id: "frame",
      src: "",
      style: { cssText: "", opacity: "" },
      contentWindow: {
        get location(): never {
          throw new DOMException("cross-origin");
        },
        postMessage(msg: any, _origin: string, transfer?: Transferable[]) {
          posted.push({ msg, transfer });
        },
      },
      addEventListener() {},
    };
    const metas: Record<string, string> = {
      "erga-doc": "abcd1234",
      "erga-person": person,
      "erga-pages": `${PAGES}/ada/notes/`,
      "erga-page": "index.html",
    };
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
    viewerFrames(PAGES);
    for (const fn of listeners.get("message") ?? []) {
      fn({ origin: PAGES, source: fakeFrame.contentWindow, data: { type: "erga-pf-ready" } });
    }
    const port = posted.find((p) => p.msg?.type == "erga-pf-port")!.transfer![0] as MessagePort;
    let nextId = 1;
    const ask = (path: string, extra: Record<string, unknown> = {}) =>
      new Promise<{ status: number; headers: [string, string][]; text: string }>((resolve) => {
        const id = nextId++;
        const onMsg = (ev: MessageEvent) => {
          if (ev.data?.id != id || ev.data?.type == "erga-pf-ack") return;
          port.removeEventListener("message", onMsg);
          resolve({
            status: ev.data.status,
            headers: ev.data.headers,
            text: ev.data.body ? new TextDecoder().decode(ev.data.body) : "",
          });
        };
        port.addEventListener("message", onMsg);
        port.start();
        port.postMessage({ type: "erga-pf-fetch", id, method: "GET", path, ...extra });
      });
    return {
      ask,
      close: () => port.close(),
      api: win.ergaFrames as { clearDocCache: () => Promise<void>; invalidateVer: () => void },
    };
  };

  try {
    // 1. Cold visit as alice: live page unlocks v1, style.css fetches live and populates DOC_FILES_CACHE under alice.
    const tab1 = mountTab("alice");
    const p1 = await tab1.ask("/ada/notes/index.html", { navigate: true, pageHeader: true });
    expect(p1.status).toBe(200);
    const c1 = await tab1.ask("/ada/notes/style.css");
    expect([c1.status, c1.text]).toEqual([200, "body{color:teal}"]);
    expect(fetches.map((f) => new URL(f.url).pathname)).toEqual(["/d/abcd1234/files/index.html", "/d/abcd1234/files/style.css"]);
    const aliceV1Key = docFileCacheKey(APP, "alice", "abcd1234", "v1", "style.css");
    await waitFor(() => !!store.get(DOC_FILES_CACHE)?.has(aliceV1Key));
    expect(store.get(DOC_FILES_CACHE)?.has(aliceV1Key)).toBe(true);
    tab1.close();

    // 2. Warm visit as alice (same v1): style.css CANNOT hit cache before live page unlocks it; after live page answers v1,
    //    style.css serves from DOC_FILES_CACHE with 0 network requests and intact frame CSP.
    fetches.length = 0;
    const tab2 = mountTab("alice");
    const p2 = await tab2.ask("/ada/notes/index.html", { navigate: true, pageHeader: true });
    expect(p2.status).toBe(200);
    const c2 = await tab2.ask("/ada/notes/style.css");
    expect([c2.status, c2.text]).toEqual([200, "body{color:teal}"]);
    expect(c2.headers.some(([k, v]) => k == "content-security-policy" && v == `frame-ancestors ${APP}`)).toBe(true);
    expect(fetches.map((f) => new URL(f.url).pathname)).toEqual(["/d/abcd1234/files/index.html"]);
    tab2.close();

    // 3. Shared browser isolation: bob opens the same doc (even if alice's cache wasn't wiped yet) -> bob NEVER hits alice's key.
    fetches.length = 0;
    const tabBob = mountTab("bob");
    await tabBob.ask("/ada/notes/index.html", { navigate: true, pageHeader: true });
    const cBob = await tabBob.ask("/ada/notes/style.css");
    expect(cBob.status).toBe(200);
    expect(fetches.map((f) => new URL(f.url).pathname)).toEqual(["/d/abcd1234/files/index.html", "/d/abcd1234/files/style.css"]);
    tabBob.close();

    // 4. Document edited -> live page returns v2 -> old v1 entries for abcd1234 are pruned and style.css fetches live for v2.
    fetches.length = 0;
    pageVer = "v2";
    cssVer = "v2";
    cssBody = "body{color:navy}";
    const tab3 = mountTab("alice");
    await tab3.ask("/ada/notes/index.html", { navigate: true, pageHeader: true });
    const c3 = await tab3.ask("/ada/notes/style.css");
    expect([c3.status, c3.text]).toEqual([200, "body{color:navy}"]);
    expect(fetches.map((f) => new URL(f.url).pathname)).toEqual(["/d/abcd1234/files/index.html", "/d/abcd1234/files/style.css"]);
    const aliceV2Key = docFileCacheKey(APP, "alice", "abcd1234", "v2", "style.css");
    await waitFor(() => !!store.get(DOC_FILES_CACHE)?.has(aliceV2Key) && !store.get(DOC_FILES_CACHE)?.has(aliceV1Key));
    expect(store.get(DOC_FILES_CACHE)?.has(aliceV1Key)).toBe(false);
    expect(store.get(DOC_FILES_CACHE)?.has(aliceV2Key)).toBe(true);
    tab3.close();

    // 5. Unshared person -> live page returns 403 -> clears DOC_FILES_CACHE for abcd1234 immediately and serves nothing from copy.
    fetches.length = 0;
    pageStatus = 403;
    const tab4 = mountTab("alice");
    const denied = await tab4.ask("/ada/notes/index.html", { navigate: true, pageHeader: true });
    expect(denied.status).toBe(403);
    await waitFor(() => (store.get(DOC_FILES_CACHE)?.size ?? 0) == 0);
    expect(store.get(DOC_FILES_CACHE)?.size ?? 0).toBe(0);
    tab4.close();

    // 6. Signed-out browser (SIGNED_OUT mark present) never writes to DOC_FILES_CACHE.
    pageStatus = 200;
    signedOutMark = true;
    const tab5 = mountTab("alice");
    await tab5.ask("/ada/notes/index.html", { navigate: true, pageHeader: true });
    await tab5.ask("/ada/notes/style.css");
    await new Promise((r) => setImmediate(r));
    expect(store.get(DOC_FILES_CACHE)?.size ?? 0).toBe(0);
    tab5.close();
  } finally {
    for (const k of keys) {
      const desc = saved[k];
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
});

test("ShellRoom clears versioned document cache before reloading on 4403 unshare/removal", async () => {
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const events: string[] = [];
  let finishClear!: () => void;
  const clearDone = new Promise<void>((r) => {
    finishClear = r;
  });
  Object.defineProperty(globalThis, "window", {
    value: {
      ergaFrames: {
        clearDocCache: () => {
          events.push("clear-start");
          return clearDone.then(() => {
            events.push("clear-done");
          });
        },
      },
    },
    configurable: true,
    writable: true,
  });

  let sock: any = null;
  const fakeSocket = () => {
    const s = {
      readyState: 1,
      binaryType: "arraybuffer",
      onopen: null as (() => void) | null,
      onmessage: null as ((e: { data: unknown }) => void) | null,
      onclose: null as ((e: { code: number }) => void) | null,
      onerror: null as ((e: unknown) => void) | null,
      send() {},
      close() {},
    };
    sock = s;
    return s as unknown as WebSocket;
  };

  try {
    const room = new ShellRoom({
      url: () => "wss://erga.example/d/abcd1234/api/room?events=1&shell=1",
      onEvent: () => {},
      onPresence: () => {},
      onStatus: () => {},
      createSocket: fakeSocket,
      onReload: () => {
        events.push("reload");
      },
    });
    sock.onopen?.();
    sock.onclose?.({ code: 4403 });
    await new Promise((r) => setImmediate(r));
    expect(events).toEqual(["clear-start"]);
    finishClear();
    await waitFor(() => events.includes("reload"));
    expect(events).toEqual(["clear-start", "clear-done", "reload"]);
    room.close();
  } finally {
    if (prevWin) Object.defineProperty(globalThis, "window", prevWin);
    else delete (globalThis as Record<string, unknown>).window;
  }
});

test("parentFetchWorker forwards bypass=true on cache: no-store/reload/no-cache fetches and false on default", async () => {
  const PAGES = "https://abcd1234-ada.pages.example";
  const keys = ["self", "location", "caches", "navigator"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const listeners = new Map<string, ((e: any) => void)[]>();
  const fakeClients = {
    claim: async () => {},
    get: async () => ({ id: "c1", url: `${PAGES}/ada/notes/index.html`, postMessage() {} }),
    matchAll: async () => [],
  };
  Object.defineProperty(globalThis, "location", { value: new URL(`${PAGES}/erga-sw.js`), configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true, writable: true });
  Object.defineProperty(globalThis, "caches", {
    value: {
      match: async () => undefined,
      open: async () => ({ put: async () => {} }),
      delete: async () => true,
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "self", {
    value: {
      addEventListener: (t: string, fn: (e: any) => void) => {
        const list = listeners.get(t) ?? [];
        list.push(fn);
        listeners.set(t, list);
      },
      skipWaiting: async () => {},
      clients: fakeClients,
    },
    configurable: true,
    writable: true,
  });

  const ch = new MessageChannel();
  const seen: { path: string; bypass: boolean }[] = [];
  ch.port1.onmessage = (ev: MessageEvent) => {
    if (ev.data?.type != "erga-pf-fetch") return;
    seen.push({ path: ev.data.path, bypass: ev.data.bypass });
    ch.port1.postMessage({ type: "erga-pf-ack", id: ev.data.id });
    ch.port1.postMessage({
      id: ev.data.id,
      status: 200,
      statusText: "OK",
      headers: [["content-type", "text/css"]],
      body: new TextEncoder().encode("body{}").buffer,
    });
  };
  ch.port1.start();

  try {
    parentFetchWorker();
    for (const fn of listeners.get("message") ?? []) {
      fn({ data: { type: "erga-pf-port" }, ports: [ch.port2], source: { id: "c1", url: `${PAGES}/ada/notes/index.html` } });
    }
    const dispatch = async (cache: RequestCache) => {
      let replied: Promise<Response> | Response | undefined;
      const req = new Request(`${PAGES}/ada/notes/style.css`);
      Object.defineProperty(req, "cache", { value: cache, configurable: true });
      for (const fn of listeners.get("fetch") ?? []) {
        fn({ request: req, clientId: "c1", respondWith: (p: Promise<Response> | Response) => (replied = p), waitUntil() {} });
      }
      await replied;
    };
    await dispatch("default");
    await dispatch("no-store");
    await dispatch("reload");
    await dispatch("no-cache");
    expect(seen).toEqual([
      { path: "/ada/notes/style.css", bypass: false },
      { path: "/ada/notes/style.css", bypass: true },
      { path: "/ada/notes/style.css", bypass: true },
      { path: "/ada/notes/style.css", bypass: true },
    ]);
  } finally {
    ch.port1.close();
    ch.port2.close();
    for (const k of keys) {
      const d = saved[k];
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
});

test("server/documents/view.ts emits meta erga-person only for a person's own browser session (no signed-out, view-link, or agent)", async () => {
  const dir = new Directory(memory(), { admins: ["root"], defaults: { public_sharing: true }, credentialSecret: "a-secret" });
  const root = { login: "root", admin: true };
  for (const login of ["ada", "bo"]) await Effect.runPromise(dir.users.add(root, login));
  const { doc } = await dir.add({ id: "epmeta01", owner: "ada", title: "Meta Check", created: 1, expires: null });
  await Effect.runPromise(dir.share({ login: "ada" }, doc.id, "bo", "viewer"));

  let activeSession: Session | null = null;
  const platform = {
    sessionOf: async () => activeSession,
    directory: dir,
    secret: "secret-".repeat(6),
    dev: () => false,
    pagesDomain: () => "pages.example",
    signIn: { mode: "oauth" },
    deploy: { cloudflare: false },
    edge: { cache: null, background: (work: Promise<unknown>) => void work.catch(() => {}) },
    docs: {
      view: async () => ({
        role: "viewer" as const,
        name: null,
        test: false,
        ver: "v1",
        file: "index.html",
        canonical: "",
        quiet: false,
      }),
    },
  } as unknown as Platform;

  const renderFor = async (session: Session | null, headers: Record<string, string> = {}) => {
    activeSession = session;
    forgetDecisions(doc.id);
    const res = await respond(documentRoutes, new Request(`https://erga.example/ada/${doc.slug}`, { headers }), platform);
    expect(res.status).toBe(200);
    return res.text();
  };

  // A browser that opened the document's share link while nobody was signed in.
  const Cookie = await linkReader(platform, "https://erga.example", doc.id, "ada", "root");

  // 1. Signed-in browser person -> emits lowercased <meta name="erga-person">
  const personHtml = await renderFor({ login: "Bo", name: "Bo" });
  expect(personHtml).toContain('<meta name="erga-person" content="bo">');

  // 2. Signed out, by the document's share link -> NEVER emits erga-person
  const publicHtml = await renderFor(null, { Cookie });
  expect(publicHtml).not.toContain('meta name="erga-person"');

  // 3. View-link / server browser session (session.view) -> NEVER emits erga-person
  const viewHtml = await renderFor({ login: "bo", name: "Bo", view: true });
  expect(viewHtml).not.toContain('meta name="erga-person"');

  // 4. Agent session (session.agent) -> NEVER emits erga-person
  const agentHtml = await renderFor({
    login: "bo",
    name: "Bo",
    agent: {
      id: "g1",
      login: "bo",
      label: "Bot",
      scope: "document",
      docId: doc.id,
      expires: Date.now() + 60_000,
      created: 1,
      lastUsed: null,
    },
  });
  expect(agentHtml).not.toContain('meta name="erga-person"');
});
