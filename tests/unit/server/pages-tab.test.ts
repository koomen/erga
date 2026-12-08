// A tab at an address of a pages origin (server/documents/pages-origin.ts, tabAddress). A pages origin is for the
// viewer's frame. Any top-level tab navigation there (HTML pages, non-HTML files, or root-relative Erga links)
// redirects to the same path and query on the app's host (stripping erga-* frame query params). The app host then
// enforces live session access and serves HTML in the viewer or raw files directly on the app origin (no loop).

import { afterAll, expect, test } from "bun:test";
import { tabAddress } from "../../../server/documents/pages-origin.ts";
import { PAGE_HEADER } from "../../../shared/offline.ts";
import { useAssets } from "../../../server/pages/index.ts";
import { person, ROOT, server } from "../../helpers/app";

afterAll(() => useAssets(null));

/** A deployed server: its app at `app`, its documents' pages under erga-pages.example, or all on the one host `shared`. */
const deployed = (app: string | null = "erga.example", shared: string | null = null) =>
  ({ pagesDomain: () => "erga-pages.example", pagesShared: () => shared, deploy: { app } }) as never;
const PAGES = "https://abcd1234-ada.erga-pages.example";
/** Where a request to `address` goes, as the browser says what it is for (Sec-Fetch-Dest). */
const goes = (address: string, dest: string | null = "document", platform = deployed(), init: RequestInit = {}) =>
  tabAddress(
    new Request(address, { ...init, headers: { ...(dest ? { "sec-fetch-dest": dest } : {}), ...init.headers } }),
    new URL(address),
    platform
  );

test("a tab at any address on a pages origin (HTML, non-HTML file, or root-relative link) goes to the app's host, stripping erga-* params", () => {
  expect(goes(`${PAGES}/koomen/erga-architecture-master`)).toBe("https://erga.example/koomen/erga-architecture-master");
  expect(goes(`${PAGES}/koomen/erga-architecture-master?x=1&y=two`)).toBe("https://erga.example/koomen/erga-architecture-master?x=1&y=two");
  expect(goes(`${PAGES}/ada/notes/blog/post.html?erga-pass=secret&erga-edit&x=1&erga-y=40`)).toBe(
    "https://erga.example/ada/notes/blog/post.html?x=1"
  );
  expect(goes(`${PAGES}/_home/index.html?erga-pass=secret`)).toBe("https://erga.example/_home/index.html");
  expect(goes(`${PAGES}/`)).toBe("https://erga.example/");
  expect(goes(`${PAGES}/documents`)).toBe("https://erga.example/documents");
  // Non-HTML files redirect to the app host too (view.ts serves raw files directly on the app host, so there is no loop).
  for (const file of ["style.css", "assets/owl.png", "data.json", "notes.md", "report.pdf", "a%20b.PNG"])
    expect(goes(`${PAGES}/ada/notes/${file}`), file).toBe(`https://erga.example/ada/notes/${file}`);
  // A host under the pages domain that names no document, and the one host that all documents share.
  expect(goes("https://www.erga-pages.example/documents")).toBe("https://erga.example/documents");
  expect(goes("https://pages.example/ada/notes/index.html", "document", deployed("erga.example", "pages.example"))).toBe(
    "https://erga.example/ada/notes/index.html"
  );
});

test("only a tab's own GET goes anywhere: a frame, a page's fetch, a socket, a form and the editor's fetch of its page stay", () => {
  const plain = `${PAGES}/ada/notes`,
    page = `${PAGES}/ada/notes/index.html`;
  for (const at of [plain, page]) {
    for (const dest of ["iframe", "frame", "empty", "script", "image", "websocket", null])
      expect(goes(at, dest), `${dest} ${at}`).toBeNull();
    expect(goes(at, "document", deployed(), { method: "POST" })).toBeNull();
    expect(goes(at, "document", deployed(), { method: "HEAD" })).toBeNull();
    // (page-runtime/room/offline-page.ts, and the worker's own fetch for a frame: client/inline/offline-sw.ts.)
    expect(goes(at, "empty", deployed(), { headers: { [PAGE_HEADER]: "1" } })).toBeNull();
  }
});

test("no loop: a server whose app's host would be a pages origin sends no tab on", () => {
  expect(goes(`${PAGES}/ada/notes`, "document", deployed("www.erga-pages.example"))).toBeNull();
  expect(goes("https://pages.example/ada/notes", "document", deployed("pages.example", "pages.example"))).toBeNull();
});

test("no address sends a tab to another site: the host is the server's own, never the request's", () => {
  for (const path of [
    "//evil.example/x",
    "/\\evil.example/x",
    "/%2F%2Fevil.example",
    "/https://evil.example/",
    "/@evil.example",
    "/.evil.example",
  ]) {
    const to = goes(`${PAGES}${path}?next=https://evil.example/`);
    expect(to, path).toStartWith("https://erga.example/");
    expect(new URL(to!).origin, path).toBe("https://erga.example");
  }
});

test("a server that doesn't know its app's host sends no tab on; local development's is localhost, on the same port", () => {
  expect(goes(`${PAGES}/ada/notes`, "document", deployed(null))).toBeNull();
  expect(goes(`${PAGES}/ada/notes/index.html`, "document", deployed(null))).toBeNull();
  const local = { pagesDomain: () => "localhost", pagesShared: () => null, deploy: { app: null } } as never;
  expect(goes("http://abcd1234-ada.localhost:4400/ada/notes?x=1", "document", local)).toBe("http://localhost:4400/ada/notes?x=1");
  expect(goes("http://abcd1234-ada.localhost/ada/notes/index.html?erga-pass=p", "document", local)).toBe(
    "http://localhost/ada/notes/index.html"
  );
});

test("the whole app: a tab on a document's pages origin lands on the document; its frame, files and fetches work via cookie", async () => {
  const s = server();
  await s.dir.config.set({ login: "tester", admin: true }, "parent_fetch_frames", false);
  const p = await person(s);
  const id = await p.make();
  expect((await p.get(`/d/${id}/api/stored/style.css`, { method: "PUT", body: "body{}" })).status).toBe(200);
  const address = (await p.tool<{ address: string }>("ls", { document: id })).result!.address;
  const html = await (await p.get(address)).text();
  const meta = (name: string) => new RegExp(`<meta name="${name}" content="([^"]*)"`).exec(html)?.[1].replace(/&amp;/g, "&") ?? "";
  const files = meta("erga-pages"),
    pass = meta("erga-pass"),
    pages = new URL(files).origin;
  const as = (dest: string, u: string, init: RequestInit = {}) =>
    s.fetch(u, { ...init, headers: { "Sec-Fetch-Dest": dest, ...init.headers } });
  const to = async (r: Promise<Response>) => (async (a) => (a.status == 302 ? a.headers.get("location") : `(${a.status})`))(await r);

  // The document's own address, written on the pages origin: the tab goes to it on the app, which answers with the viewer.
  const tab = await as("document", `${pages}${address}?x=1`);
  expect([tab.status, tab.headers.get("location"), tab.headers.get("cache-control")]).toEqual([
    302,
    `${ROOT}${address}?x=1`,
    "private, no-store",
  ]);
  expect((await p.get(tab.headers.get("location")!)).status).toBe(200);
  expect(await to(as("document", `${pages}/documents`))).toBe(`${ROOT}/documents`);
  // Not a tab, without trailing slash: 404.
  for (const dest of ["iframe", "empty"]) expect(await to(as(dest, `${pages}${address}`)), dest).toBe("(404)");
  expect(await to(as("document", `${pages}${address}`, { method: "POST" }))).toBe("(404)");

  // The page under its clean path: bootstrap ?erga-pass= sets cookie; follow-up fetches use cookie + Sec-Fetch-Site: same-origin.
  const page = `${files}index.html`;
  const first = await as("iframe", `${page}?erga-pass=${encodeURIComponent(pass)}`);
  expect(first.status).toBe(200);
  const cookie = first.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  expect(cookie).toStartWith("__Host-erga-pass=");
  expect(await (await as("empty", page, { headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" } })).text()).not.toContain(
    "erga-hello"
  );
  expect(
    await (await as("empty", page, { headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin", [PAGE_HEADER]: "1" } })).text()
  ).toContain("erga-hello");
  // In a tab: redirects to the app host, stripping erga-pass and erga-edit.
  const firstTab = await to(as("document", `${page}?erga-pass=${encodeURIComponent(pass)}&erga-edit&x=1`));
  expect(firstTab).toBe(`${ROOT}${address}/index.html?x=1`);
  expect(await p.location(firstTab!)).toBe(`${address}?x=1`);
  // Without a valid pass or cookie, an iframe gets 403 while a top-level tab still redirects to the app host.
  expect(await to(as("document", `${pages}${address}/index.html`))).toBe(`${ROOT}${address}/index.html`);
  expect((await as("iframe", `${pages}${address}/index.html?erga-pass=bogus`)).status).toBe(403);

  // A file of the document in a tab: served directly on the app host (sandboxed, no redirect loop).
  const cssTab = await to(as("document", `${files}style.css`));
  expect(cssTab).toBe(`${ROOT}${address}/style.css`);
  const css = await p.get(`${address}/style.css`);
  expect([css.status, css.headers.get("content-security-policy"), await css.text()]).toEqual([
    200,
    "sandbox, frame-ancestors 'self'",
    "body{}",
  ]);
});
