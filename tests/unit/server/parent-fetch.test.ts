// Parent-fetch frames prototype: server setting (off by default), identical public loader on pages origins,
// 403 for direct file requests and non-Erga service worker scripts, app-origin GET /d/<id>/files/<path> auth/headers,
// and ShellRoom MessagePort binary Yjs relay.

import { expect, test } from "bun:test";
import { app } from "../../../server/app.ts";
import { respond } from "../../../server/http.ts";
import { useAssets } from "../../../server/pages/index.ts";
import { SETTINGS } from "../../../server/directory/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { ShellRoom } from "../../../client/shell/shell-room.ts";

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

function makePlatform(opts: { parentFetch: boolean; role?: "owner" | "viewer" | null; session?: Session | null; publicDoc?: boolean }) {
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
    pagesShared: () => null,
    dev: () => false,
    deploy: { app: "erga.example", domains: [], version: "test", deployer: null },
    signIn: { mode: "oauth", at: "inside", apps: {}, origins: {}, devLogin: null, encryptionKey: null },
    sessionOf: async () => opts.session ?? null,
    assets: async () => new Response("asset", { status: 200 }),
    edge: { cache: null, background: () => {}, siteRecheckMs: 5000 },
    directory: {
      config: {
        get: async (k: string) => (k == "parent_fetch_frames" ? opts.parentFetch : k == "feedback" ? true : false),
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

async function waitFor(ok: () => boolean) {
  for (let i = 0; i < 50 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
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

  // Identical loader bytes across different documents and paths (no document content, no Set-Cookie).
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

  // Direct file request without SW -> 403.
  const css = await run("https://abcd1234-ada.erga-pages.example/ada/notes/style.css", { "Sec-Fetch-Dest": "style" });
  const raw = await run("https://abcd1234-ada.erga-pages.example/ada/notes/index.html");
  expect([css.status, raw.status]).toEqual([403, 403]);

  // Only /erga-sw.js is served as a service worker; any other path with Service-Worker: script gets 403.
  const sw = await run("https://abcd1234-ada.erga-pages.example/erga-sw.js", { "Service-Worker": "script" });
  const rogue = await run("https://abcd1234-ada.erga-pages.example/ada/notes/evil-sw.js", { "Service-Worker": "script" });
  expect([sw.status, rogue.status]).toEqual([200, 403]);
  expect(sw.headers.get("content-type")).toContain("text/javascript");
});

test("GET /d/<id>/files/<path> enforces setting, parent-fetch header, auth, sandbox CSP, Range, PDF, and redirects", async () => {
  const Effect = await import("effect/Effect");
  const run = (p: Platform, url: string, headers: Record<string, string> = {}) =>
    respond(
      app(() => Effect.succeed(null)),
      new Request(url, { headers }),
      p
    );

  const ada: Session = { login: "ada", name: "Ada" };
  const pf = makePlatform({ parentFetch: true, role: "owner", session: ada });
  const off = makePlatform({ parentFetch: false, role: "owner", session: ada });

  // Off by default -> 404.
  expect((await run(off, "https://erga.example/d/abcd1234/files/index.html", { "X-Erga-Parent-Fetch": "1" })).status).toBe(404);

  // Missing custom header or direct document navigation -> 403.
  expect((await run(pf, "https://erga.example/d/abcd1234/files/index.html")).status).toBe(403);
  expect(
    (
      await run(pf, "https://erga.example/d/abcd1234/files/index.html", {
        "X-Erga-Parent-Fetch": "1",
        "Sec-Fetch-Dest": "document",
      })
    ).status
  ).toBe(403);

  // Unshared signed-in user -> 403; signed-out private doc -> 401.
  const unshared = makePlatform({ parentFetch: true, role: null, session: { login: "bob", name: "Bob" } });
  expect((await run(unshared, "https://erga.example/d/abcd1234/files/index.html", { "X-Erga-Parent-Fetch": "1" })).status).toBe(403);
  const anon = makePlatform({ parentFetch: true, role: null, session: null, publicDoc: false });
  expect((await run(anon, "https://erga.example/d/abcd1234/files/index.html", { "X-Erga-Parent-Fetch": "1" })).status).toBe(401);

  // HTML page with X-Erga-Page: 1 wraps with readerPage (parentFetch: true), app-origin CSP: sandbox, X-Erga-Frame-CSP.
  const pageRes = await run(pf, "https://erga.example/d/abcd1234/files/index.html", {
    "X-Erga-Parent-Fetch": "1",
    "X-Erga-Page": "1",
    "Sec-Fetch-Site": "same-origin",
  });
  expect(pageRes.status).toBe(200);
  expect(pageRes.headers.get("content-security-policy")).toContain("sandbox");
  expect(pageRes.headers.get("x-erga-frame-csp")).toBe("frame-ancestors https://erga.example");
  const html = await pageRes.text();
  expect(html).toContain('"parentFetch":true');
  expect(html).toContain("<h1>Hello</h1>");

  // Range request on PDF -> 206 Partial Content + Content-Range + inline.
  const pdfRange = await run(pf, "https://erga.example/d/abcd1234/files/sample.pdf", {
    "X-Erga-Parent-Fetch": "1",
    Range: "bytes=0-7",
  });
  expect(pdfRange.status).toBe(206);
  expect(pdfRange.headers.get("content-type")).toBe("application/pdf");
  expect(pdfRange.headers.get("content-disposition")).toBe("inline");
  expect(pdfRange.headers.get("content-range")).toMatch(/^bytes 0-7\//);
  expect(await pdfRange.text()).toBe("%PDF-1.4");

  // Relative redirect from DO -> 204 + X-Erga-Redirect (never opaque redirect).
  const redir = await run(pf, "https://erga.example/d/abcd1234/files/blog", {
    "X-Erga-Parent-Fetch": "1",
    "X-Erga-Page": "1",
  });
  expect(redir.status).toBe(204);
  expect(redir.headers.get("x-erga-redirect")).toBe("blog/index.html");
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
  // Binary frame arrives before frame port attaches (buffered) + MSG_STORED (tag 4).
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

  // Frame sends Yjs update over port -> forwarded to WebSocket.
  const out = new Uint8Array([0, 2, 9, 9]).buffer;
  ch1.port2.postMessage(out, [out]);
  await waitFor(() => sent.some((m) => m instanceof ArrayBuffer && new Uint8Array(m)[1] == 2));
  expect(sent.some((m) => m instanceof ArrayBuffer && new Uint8Array(m)[1] == 2)).toBe(true);

  // Second port (e.g. after frame reload) gets open + cached MSG_STORED + triggers MSG_QUERY_AWARENESS (tag 3).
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
