// Parent-fetch frames prototype: viewing, navigating, reloading, live editing without an edit key, and recovery.
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { editor } from "../helpers/editor";
import { agentClosed, expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { pagesFetch } from "../helpers/pages-fetch";
import { clickInPage, clickOn } from "../helpers/press";
import { docFrame, editorUp, inDoc, viewing, where } from "./viewer";

const s = await servers.of("parent-fetch", {
  env: { ERGA_SERVER_CONFIG: JSON.stringify({ parent_fetch_frames: true }) },
});

const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const PDF_MIN = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

journey("parent-fetch frames view, edit without an edit key, and recover", () => {
  let page: Page, dir: string, address: string, path: string, pagesUrl: string;
  const apiKeys: string[] = [];
  const sockets: string[] = [];

  test("opening from /documents loads styles, scripts, image, PDF, links, and reload with zero pages-origin credentials", async ({
    tab,
  }) => {
    page = tab.page;
    tab.strict = true;
    await page.setViewportSize({ width: 1200, height: 760 });
    await agentClosed(page);

    dir = mkdtempSync(join(s.scratch, "pf-"));
    writeFileSync(join(dir, "style.css"), "h1 { color: rgb(20, 120, 160); }\n");
    writeFileSync(join(dir, "app.js"), `document.documentElement.dataset.appRan = "yes";\n`);
    writeFileSync(join(dir, "dot.png"), PNG_1X1);
    writeFileSync(join(dir, "sample.pdf"), PDF_MIN);
    writeFileSync(
      join(dir, "other.html"),
      `<!doctype html><html><head><meta charset="utf-8"><title>Other</title><link rel="stylesheet" href="style.css"></head><body><h1>Other page</h1><p><a href="index.html">Back</a></p></body></html>\n`
    );
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><head><meta charset="utf-8"><title>Parent Fetch</title><link rel="stylesheet" href="style.css"><script src="app.js" defer></script></head><body><h1>Parent Fetch</h1><p>Start text.</p><p><a href="other.html">Other</a> · <a href="sample.pdf">PDF</a></p><img id="dot" src="dot.png" alt="dot"></body></html>\n`
    );
    address = await s.open(dir);
    path = new URL(address).pathname;

    page.on("request", (req) => {
      if (req.url().includes("/api/key")) apiKeys.push(req.url());
    });
    page.on("websocket", (ws) => sockets.push(ws.url()));

    await page.goto(`${s.root}/documents`);
    const row = page.locator(`a[href^="${path}"]`).first();
    await until(() => row.isVisible(), 10_000, "the document appears on /documents");
    await clickOn(page, `a[href^="${path}"]`);

    await expect
      .poll(() =>
        inDoc<{ h1: string; color: string; app: string; img: number; pass: boolean; cookie: string }>(
          page,
          `(() => { const h = document.querySelector("h1"); const i = document.getElementById("dot"); return h ? { h1: h.textContent, color: getComputedStyle(h).color, app: document.documentElement.dataset.appRan || "", img: i ? i.naturalWidth : 0, pass: location.search.includes("erga-pass"), cookie: document.cookie } : null; })()`
        )
      )
      .toEqual({ h1: "Parent Fetch", color: "rgb(20, 120, 160)", app: "yes", img: 1, pass: false, cookie: "" });

    pagesUrl = docFrame(page)!.url();
    expect(new URL(pagesUrl).hostname).toMatch(/\.localhost$/);
    expect(await page.evaluate(() => document.querySelector('meta[name="erga-pass"]'))).toBeNull();
    // No cookies set on the pages origin either (including HttpOnly).
    const pagesCookies = (await page.context().cookies()).filter((c) => c.domain.endsWith("localhost"));
    expect(pagesCookies).toEqual([]);

    // Range request for PDF through the SW returns 206 Partial Content.
    expect(
      await inDoc<{ status: number; range: string | null; text: string }>(
        page,
        `(async () => { const r = await fetch("sample.pdf", { headers: { Range: "bytes=0-7" } }); return { status: r.status, range: r.headers.get("content-range"), text: await r.text() }; })()`
      )
    ).toEqual({ status: 206, range: `bytes 0-7/${PDF_MIN.length}`, text: "%PDF-1.4" });

    // Opening an owned doc from /documents opens in edit mode; switch to view mode to test plain link navigation + reload.
    await expect.poll(() => editorUp(page)).toBe(true);
    await clickOn(page, "#btn-edit");
    await expect.poll(() => viewing(page)).toBe(true);

    // Following a link opens another page in the frame and returns cleanly.
    await clickInPage(page, page.frameLocator("#frame").getByRole("link", { name: "Other", exact: true }));
    await expect.poll(() => inDoc<string>(page, `document.querySelector("h1")?.textContent`)).toBe("Other page");
    await clickInPage(page, page.frameLocator("#frame").getByRole("link", { name: "Back", exact: true }));
    await expect.poll(() => inDoc<string>(page, `document.querySelector("h1")?.textContent`)).toBe("Parent Fetch");

    // Normal reload still loads through the SW cleanly.
    await page.reload();
    await expect.poll(() => inDoc<string>(page, `document.querySelector("h1")?.textContent`)).toBe("Parent Fetch");
  });

  test("editing relays Yjs over MessagePort with no edit key and syncs to a second tab", async () => {
    const tab2 = await page.context().newPage();
    await tab2.setViewportSize({ width: 1200, height: 760 });
    await agentClosed(tab2);
    await tab2.goto(address);
    await expect.poll(() => inDoc<string>(tab2, `document.querySelector("h1")?.textContent`)).toBe("Parent Fetch");

    await clickOn(page, ".erga-edit-button");
    await expect.poll(() => editorUp(page)).toBe(true);
    expect(await where(page)).toBe(`${path}?edit`);

    const ed = editor(page, { address, dir, file: join(dir, "index.html") });
    await ed.loaded();
    await ed.clickEnd("p");
    await ed.type(" Live edit!");

    await expect.poll(() => inDoc<string>(tab2, `document.querySelector("p")?.textContent`)).toContain("Live edit!");
    expect(apiKeys).toEqual([]);
    expect(sockets.filter((u) => new URL(u).hostname.endsWith(".localhost"))).toEqual([]);
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("erga:key:")))).toEqual([]);

    await tab2.close();
  });

  test("recovery handles lost SW port, direct 403 file access, and frame opened in its own tab", async () => {
    // 1. Clear the SW's port; the next subresource request recovers via erga-pf-need-port.
    const cssStatus = await inDoc<number>(
      page,
      `(async () => { navigator.serviceWorker.controller.postMessage({ type: "erga-pf-clear" }); const r = await fetch("style.css", { cache: "no-store" }); return r.status; })()`
    );
    expect(cssStatus).toBe(200);

    // 2. Direct file request without the SW returns 403, and a non-Erga SW script returns 403.
    const direct = await pagesFetch(new URL("style.css", pagesUrl).href, { "Sec-Fetch-Dest": "style" });
    expect(direct.status).toBe(403);
    const rogue = await pagesFetch(new URL("app.js", pagesUrl).href, { "Service-Worker": "script" });
    expect(rogue.status).toBe(403);

    // 3. Opening the frame URL in its own top-level tab shows the public loader linking back to Erga.
    const standalone = await page.context().newPage();
    await standalone.goto(pagesUrl);
    await expect.poll(() => standalone.locator("a").getAttribute("href")).toContain(path);
    await standalone.close();
  });
});
