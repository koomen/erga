// Pages origin navigation and app-host document files: a pages origin serves only the identical public parent-fetch
// loader for top-level and iframe navigations (which redirects top-level tabs client-side to the app host) and 403 for
// direct subresource fetches. Document HTML and raw files are served on the app host (/d/<id>/files/* and /<owner>/<slug>/*).

import { afterAll, expect, test } from "bun:test";
import { PAGE_HEADER, PF_HEADER } from "../../../shared/offline.ts";
import { useAssets } from "../../../server/pages/index.ts";
import { person, server } from "../../helpers/app";

afterAll(() => useAssets(null));

test("the whole app: pages origin serves only the public loader (zero cookies, top-level redirect script), while app host serves files and pages", async () => {
  const s = server();
  const p = await person(s);
  const id = await p.make();
  expect((await p.get(`/d/${id}/api/stored/style.css`, { method: "PUT", body: "body{}" })).status).toBe(200);
  const address = (await p.tool<{ address: string }>("ls", { document: id })).result!.address;
  const html = await (await p.get(address)).text();
  const meta = (name: string) => new RegExp(`<meta name="${name}" content="([^"]*)"`).exec(html)?.[1].replace(/&amp;/g, "&") ?? "";
  const files = meta("erga-pages");
  const pages = new URL(files).origin;
  expect(meta("erga-pass")).toBe("");

  const as = (headers: Record<string, string>, u: string, init: RequestInit = {}) =>
    s.fetch(u, { ...init, headers: { ...headers, ...init.headers } });

  // Top-level and iframe navigations on the pages origin receive the identical public loader with zero cookies and no document bytes.
  const tab = await as({ "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" }, `${pages}${address}/index.html?x=1`);
  const frame = await as({ "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" }, `${pages}${address}/index.html`);
  expect([tab.status, frame.status, tab.headers.getSetCookie(), frame.headers.getSetCookie()]).toEqual([200, 200, [], []]);
  const [tabHtml, frameHtml] = await Promise.all([tab.text(), frame.text()]);
  expect(tabHtml).toBe(frameHtml);
  expect(tabHtml).toContain("location.replace");
  expect(tabHtml).not.toContain("erga-hello");

  // Direct non-navigation GETs and non-GET requests on the pages origin are refused with 403 and zero cookies.
  for (const r of [
    await as({ "Sec-Fetch-Dest": "style" }, `${files}style.css`),
    await as({ "Sec-Fetch-Dest": "empty" }, `${files}index.html`),
    await as({ "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" }, `${pages}${address}`, { method: "POST" }),
  ]) {
    expect([r.status, r.headers.getSetCookie()]).toEqual([403, []]);
  }

  // App-origin /d/<id>/files/ serves raw HTML without X-Erga-Page and wrapped reader HTML with X-Erga-Page: 1.
  const rawPage = await p.get(`/d/${id}/files/index.html`, { headers: { [PF_HEADER]: "1" } });
  const wrappedPage = await p.get(`/d/${id}/files/index.html`, { headers: { [PF_HEADER]: "1", [PAGE_HEADER]: "1" } });
  expect([rawPage.status, wrappedPage.status]).toEqual([200, 200]);
  expect(await rawPage.text()).not.toContain("erga-hello");
  expect(await wrappedPage.text()).toContain("erga-hello");

  // A raw file of the document opened directly on the app host is served sandboxed (no redirect loop).
  const css = await p.get(`${address}/style.css`);
  expect([css.status, css.headers.get("content-security-policy"), await css.text()]).toEqual([
    200,
    "sandbox, frame-ancestors 'self'",
    "body{}",
  ]);
});
