// Parent-fetch frames (server unit tests): setting default, public loader & SW routes, /d/<id>/files/<path>
// auth/headers/Range/PDF/Vary, narrow comments shell bridge, SSO gated() passthrough + accept-host sign-out, and sign-out chain.

import { expect, test } from "bun:test";
import { app } from "../../../server/app.ts";
import { respond } from "../../../server/http.ts";
import { signedOutAt } from "../../../server/identity/caller.ts";
import { afterSignOut } from "../../../server/identity/domain-pass.ts";
import { gated } from "../../../server/identity/index.ts";
import { useAssets } from "../../../server/pages/index.ts";
import { SETTINGS } from "../../../server/directory/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { decodeFromPage } from "../../../contracts/page/messages.ts";
import { makeCommentBridge } from "../../../page-runtime/room/port-socket.ts";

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

test("parent_fetch_frames setting defaults to true", () => {
  expect(SETTINGS.parent_fetch_frames.default).toBe(true);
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

  // When parent_fetch_frames is explicitly off -> 404, except internal server view session (worker/render.ts).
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

test("gated() passes SSO pages-origin loader and /erga-sw.js through with zero cookies while keeping accept-host sign-out under gate", async () => {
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
  const acceptOut = await runGated(
    true,
    new Request("https://accept.erga-pages.example/_edge/sign-out", {
      headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" },
    })
  );
  const legacy = await runGated(false, navReq());
  expect([loader.status, sw.status, direct.status, acceptOut.status, legacy.status]).toEqual([200, 200, 403, 302, 200]);
  expect(acceptOut.headers.get("location")).toBe("https://erga.example/auth/signed-out?end");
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
