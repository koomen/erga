// A reader sees changes live: an agent's change shows in the open page, where the reader was, before any version is
// cut; only people who can edit read the versions. And a document's page loads one time: its scripts run one time
// and its media load one time, in the viewer, in the editor, after a reload and through the pencil; in the editor
// the document is where it stays from the first frame.
//
// V2, budget 8.5 s (tests/e2e/budget.ts). The risk it covers: A reader sees an old page; the page's scripts run twice;
// a page that loads again shows its start, or loses its view. Viewing, the agent pane has no grip, or the bars come
// behind it; its width is not kept.
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { editor, type Editor } from "../helpers/editor";
import { ROOT } from "../helpers/env";
import { expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { newToken } from "../helpers/new-token";
import { clickInPage, pointerOnPage, pressOn } from "../helpers/press";
import { idOf, runTool, textOf } from "../helpers/tools";
import { moved, painted, still, views, watch, type Spot } from "./frames";
import { barOpacity, docFrame, fast, inDoc, openViewer, signIn, viewing } from "./viewer";

const s = await servers.main();

const FIRST = `<!doctype html><title>First</title><link rel="stylesheet" href="style.css"><h1>First page</h1><p><a href="second.html">Second</a></p>`;
const DRAFT = "A draft line.";
const WRITTEN = "Written by an agent.";
/** A long page: a heading, then numbered paragraphs; the first has a line of the owner's draft. */
const LONG = `<!doctype html><title>Long read</title><h1>Long read</h1>${Array.from({ length: 80 }, (_, i) => `<p>Paragraph ${i + 1}.${i ? "" : ` ${DRAFT}`}</p>`).join("")}`;

journey("a reader's open page shows an agent's change", () => {
  let page: Page, id: string, path: string, cookie: string;
  /** The tools as someone's agent has them, on the document (a token: the owner's, or with a cookie that person's). */
  const agentOf = async (as: string | null) => {
    const { token } = await newToken(s.root, { label: "Live viewer agent" }, as);
    return async (name: string, args: object) => {
      const r = await runTool(s.root, name, { document: id, ...args }, { token });
      return { ok: r.ok, text: r.ok ? textOf(r.result) : (r.error ?? "") };
    };
  };
  let agent: Awaited<ReturnType<typeof agentOf>>;
  const reader = `ada${crypto.randomUUID().slice(0, 8)}`;
  /** The text that the document's page shows. */
  const shown = async () => (await inDoc<string>(page, `document.body?.innerText ?? ""`)) ?? "";
  /** The pill at the top of the reader's page that says who writes; null: no pill. */
  const pill = () =>
    page.evaluate(() => {
      const e = document.getElementById("erga-writer");
      return e && !e.hidden ? e.textContent : null;
    });

  /** The page's address in its frame: its clean public path on the pages origin. */
  const frameAt = () => inDoc<string>(page, "location.pathname");
  /** The first page with its stylesheet as the browser got it: the heading's colour and its address. */
  const seen = () =>
    until(
      () =>
        inDoc<{ colour: string; at: string }>(
          page,
          `(() => { const css = performance.getEntriesByType("resource").find((r) => r.name.endsWith("/style.css")), h1 = document.querySelector("h1");
            return css && h1 ? { colour: getComputedStyle(h1).color, at: location.pathname } : null; })()`
        ),
      10_000,
      "the page with its stylesheet"
    );

  test("a reader's browser shows the document as it is; a second visit takes the document's files from the browser's copy", async ({
    tab,
  }) => {
    page = tab.page;
    tab.strict = true;
    const cssReqs: { status: number; etag: string; inm: string }[] = [];
    page.context().on("response", async (r) => {
      if (!r.fromServiceWorker() && !r.request().headers()["x-erga-keep"] && new URL(r.url()).pathname.endsWith("/style.css")) {
        const ah = (await r
          .request()
          .allHeaders()
          .catch(() => ({}))) as Record<string, string>;
        cssReqs.push({ status: r.status(), etag: r.headers()["etag"] ?? "", inm: ah["if-none-match"] ?? "" });
      }
    });
    const made = await runTool(s.root, "create_document", {
      title: "Live read",
      files: { "index.html": FIRST, "second.html": LONG, "style.css": "h1 { color: rgb(200, 0, 0) }" },
    });
    expect(made.ok, made.error).toBe(true);
    ({ id, address: path } = JSON.parse(textOf(made.result)) as { id: string; address: string });
    expect((await runTool(s.root, "share_document", { document: id, login: reader, role: "viewer" })).ok).toBe(true);
    cookie = await signIn(s, reader);
    agent = await agentOf(null);
    await openViewer(page, `${s.root}${path}?user=${reader}`);
    await expect.poll(shown).toContain("First page");
    // The page's files are at <id>-<owner>.localhost, which is 127.0.0.1 and ::1, and a browser tries ::1 first: the
    // server answers there too. (Was a flake: with nothing there, that try connected to itself now and then, on a
    // port that the system gave out, and the page read its own request as the answer: dev/vite-plugin.ts, alsoOnV6.)
    if (Object.values(networkInterfaces()).some((l) => l?.some((a) => a.address == "::1")))
      expect((await fetch(`http://[::1]:${s.port}/logo.png`)).ok, "the server on ::1").toBe(true);
    // The files are at the document's clean public path, validated with ETag/304 on repeat visits.
    const first = (await seen())!;
    expect(first.colour).toBe("rgb(200, 0, 0)");
    await expect.poll(() => cssReqs.length).toBeGreaterThan(0);
    const firstCss = cssReqs.at(-1)!;
    expect(firstCss.status).toBe(200);
    expect(firstCss.etag).toBeTruthy();
    expect(first.at).toBe(`${path}/index.html`);
    // Away, and back: the live page check unlocks the unchanged version and style.css is served directly from the
    // browser's per-person copy with zero network requests (while direct server ETag revalidation still returns 304).
    const before = cssReqs.length;
    await page.goto("about:blank");
    await page.goto(`${s.root}${path}?user=${reader}`);
    const second = (await seen())!;
    const reval = await fetch(`${s.root}/d/${id}/files/style.css?user=${reader}`, {
      headers: { "X-Erga-Parent-Fetch": "1", "If-None-Match": firstCss.etag },
    });
    expect([cssReqs.length, reval.status, second.colour, second.at]).toEqual([before, 304, "rgb(200, 0, 0)", first.at]);
  });

  // The reader saw the first page again after a change to the page that a link had opened.
  test("a reader who followed a link and scrolled down sees an agent's text edit patched in place quietly, without reloading or flashing a pill", async () => {
    await page.evaluate(() => {
      (window as any).sameViewer = true;
      addEventListener("message", (e) => {
        if (e.data?.type == "erga-scroll") (window as any).heardY = e.data.y;
      });
    });
    await clickInPage(page, page.frameLocator("#frame").getByRole("link", { name: "Second" }));
    await expect.poll(shown).toContain("Paragraph 80.");
    await expect.poll(() => new URL(page.url()).pathname).toBe(`${path}/second`);
    // Right after navigation Chrome can still send a wheel to the outer tab. Wait for the new
    // page to hear the pointer first, then for the viewer to hear the scroll before checking its bars.
    const heardY = () => page.evaluate(() => (window as any).heardY);
    const glass = () => barOpacity(page);
    // (The bars' fades play 8 times as fast: the checks are of where they end, not of the 700 ms they take.)
    const slow = await fast(page);
    await wheel(450, 360, 0, 480);
    await expect.poll(heardY).toBeGreaterThan(0);
    await expect.poll(glass).toEqual(["0.55", "0.55"]);
    await page.mouse.move(110, 73);
    await expect.poll(glass).toEqual(["1", "1"]);
    await pointerOnPage(page, 450, 360);
    await expect.poll(glass).toEqual(["0.55", "0.55"]);
    await page.mouse.wheel(0, -1200);
    await expect.poll(heardY).toBe(0);
    await expect.poll(glass).toEqual(["1", "1"]);
    await docFrame(page)!.evaluate(`scrollTo(0, 1200)`);
    await expect.poll(heardY).toBe(1200);
    await slow();
    const before = await frameAt();
    await inDoc(page, "window.__secondStay = true");
    // (No pill while nobody writes: not for the version that the page hears as it opens.)
    expect(await pill()).toBeNull();

    // A second tab viewing index.html stays untouched when second.html is edited: no reload and no writer pill.
    const indexTab = await page.context().newPage();
    const indexHeard: string[] = [];
    indexTab.on("websocket", (ws) => {
      if (!/watch=view/.test(ws.url())) return;
      ws.on("framereceived", ({ payload }) => {
        const ver = /"type":"view","ver":"([^"]+)"/.exec(String(payload))?.[1];
        if (ver) indexHeard.push(ver);
      });
    });
    await openViewer(indexTab, `${s.root}${path}?user=${reader}`);
    await expect.poll(() => inDoc<string>(indexTab, `document.body?.innerText ?? ""`)).toContain("First page");
    await expect.poll(() => indexHeard.length).toBeGreaterThan(0);
    const indexVerBefore = indexHeard.at(-1)!;
    await inDoc(indexTab, "window.__stay = true");

    // The agent's line takes the place of the draft's: an edit through the tools.
    const changed = await agent("edit", { path: "second.html", edits: [{ oldText: DRAFT, newText: WRITTEN }] });
    expect(changed.ok, changed.text).toBe(true);
    // No version is cut yet: a viewer has the edit in the page, in its file, and in a copy of the document.
    expect(((await runTool(s.root, "versions", { document: id })).result as { pending: boolean }).pending).toBe(true);
    const as = { Cookie: cookie };
    const pfPageRes = await fetch(`${s.root}/d/${id}/files/second.html`, {
      headers: { ...as, "X-Erga-Parent-Fetch": "1", "X-Erga-Page": "1", "Sec-Fetch-Site": "same-origin" },
    });
    expect(await pfPageRes.text()).toContain(WRITTEN);
    const pfRawRes = await fetch(`${s.root}/d/${id}/files/second.html`, {
      headers: { ...as, "X-Erga-Parent-Fetch": "1", "Sec-Fetch-Site": "same-origin" },
    });
    expect(await pfRawRes.text()).toContain(WRITTEN);
    const copy = (await fetch(`${s.root}/new?from=${id}`, { headers: as, redirect: "manual" })).headers
      .get("location")!
      .replace(/[?&]edit$/, "");
    expect(await (await fetch(`${s.root}${copy}/doc/second.html`, { headers: as })).text()).toContain(WRITTEN);

    await expect.poll(shown).toContain(WRITTEN);
    await expect.poll(async () => Math.abs(Number(await inDoc(page, `scrollY`)) - 1200)).toBeLessThan(4);
    expect(await shown()).toContain("Long read");
    expect(new URL(page.url()).pathname).toBe(`${path}/second`);
    expect(await page.evaluate(() => (window as any).sameViewer)).toBe(true);
    // Patched in place: same iframe window, same clean public path, and no writer pill.
    expect(await inDoc<boolean>(page, "window.__secondStay === true"), "second.html patched in place without reload").toBe(true);
    expect(await frameAt()).toBe(`${path}/second.html`);
    expect(await frameAt()).toBe(before);
    expect(await pill()).toBeNull();
    // The tab on index.html heard the new version, updated its meta prefix, and neither reloaded nor flashed the writer pill.
    await expect.poll(() => indexHeard.at(-1)).not.toBe(indexVerBefore);
    expect(await inDoc<boolean>(indexTab, "window.__stay === true"), "index.html tab did not reload").toBe(true);
    expect(
      await indexTab.evaluate(() => {
        const e = document.getElementById("erga-writer");
        return e && !e.hidden ? e.textContent : null;
      }),
      "index.html tab shows no writer pill"
    ).toBeNull();
    await indexTab.close();
    // The change adds no entry to the tab's history: Back goes to the page before, not to the old version of this one.
    await page.evaluate(() => history.back());
    await expect.poll(shown).toContain("First page");
    await expect.poll(() => new URL(page.url()).pathname).toBe(path);
  });

  test("only people who can edit read the versions: a viewer lists none, reads no old file, sees no diff and restores none; a bad token gets nothing", async () => {
    // The draft's line is only in the first version now: the agent's change took its place.
    const old = "v1";
    // Each as their agent does (a token).
    const [asOwner, asViewer] = [agent, await agentOf(cookie)];
    const ONLY = "Only people who can edit a document read its versions.";
    // The owner reads all of it.
    expect((await asOwner("read", { path: "second.html", version: old })).text).toContain(DRAFT);
    expect((await asOwner("versions", { from: old })).text).toContain(DRAFT);
    // The viewer reads the document as it is, and nothing of before: in the page (a session) and as their agent.
    const now = (await asViewer("read", { path: "second.html" })).text;
    expect(now).toContain("<h1>");
    expect(now).not.toContain(DRAFT);
    const inPage = await runTool(s.root, "versions", { document: id }, { cookie, origin: s.root });
    expect([inPage.status, inPage.error]).toEqual([403, ONLY]);
    for (const [tool, args] of [
      ["versions", {}],
      ["versions", { from: old }],
      ["versions", { from: old, to: "current" }],
      ["read", { path: "second.html", version: old }],
    ] as const) {
      const r = await asViewer(tool, args);
      expect([tool, r.ok, r.text]).toEqual([tool, false, ONLY]);
    }
    expect((await runTool(s.root, "restore_version", { document: id, version: old }, { cookie, origin: s.root })).status).toBe(403);
    // No version is chosen for viewers: they see the document as it is.
    const publish = await fetch(`${s.root}/api/docs/${id}/publish`, {
      method: "POST",
      headers: { Origin: s.root, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "manual", versionId: old }),
    });
    expect(publish.status).toBe(404);
    expect((await fetch(`${s.root}/d/${id}/pub/index.html`)).status).toBe(404);
    expect((await runTool(s.root, "versions", { document: id }, { token: "erga_forged" })).status).toBe(401);
  });

  /** A document of its own (the first one's viewers hear of a change at most every 2 s), open in the tab at #place. */
  const openOwn = async (title: string, files: Record<string, string>) => {
    const made = await runTool(s.root, "create_document", { title, files });
    expect(made.ok, made.error).toBe(true);
    const own = JSON.parse(textOf(made.result)) as { id: string; address: string };
    await page.goto(`${s.root}${own.address}#place`);
    // (With its stylesheet, and the viewer's band and seat applied. The files' address of someone who can edit has no version in it.)
    const at = `performance.getEntriesByType("resource").some((r) => r.name.endsWith("/style.css")) && document.readyState == "complete" ? location.pathname : null`;
    expect(await until(() => inDoc<string>(page, at), 10_000, "the page with its stylesheet")).toBe(`${own.address}/index.html`);
    await until(
      () => page.evaluate(() => !document.documentElement.classList.contains("erga-band-wait")),
      10_000,
      "the page shows in its seat"
    );
    return own;
  };
  /** The mouse's wheel, over a point of the document's page. */
  const wheel = async (x: number, y: number, dx: number, dy: number) => {
    const at = await page.evaluate(() => document.getElementById("frame")!.getBoundingClientRect());
    await pointerOnPage(page, at.left + x, at.top + y);
    await page.mouse.wheel(dx, dy);
  };
  /** The page that shows is the only one, and it is in sight (a page that loads again is out of sight until it has its view). */
  const shows = async () =>
    (await page.evaluate(() => document.querySelectorAll("iframe.erga-view").length)) == 1 &&
    (await inDoc<string>(page, `getComputedStyle(document.documentElement).visibility`)) == "visible";

  // Was a bug (Pete's): each time the page loaded again, the reader saw its start, then a jump to where they were;
  // loaded again by the person, a page in the viewer opened at its top.
  test("someone who can edit, scrolled down a long page: text & style edits patch in place quietly, script edits reload cleanly with scroll preserved, and polled fetch() data never triggers reload", async () => {
    const own = await openOwn("Live scroll", {
      "index.html": `${LONG.replace("<h1>", `<link rel="stylesheet" href="style.css"><h1>`)}<p>The last line.</p><script>window.__scriptVer = 1; window.__dataEvents = []; addEventListener("erga-files-changed", (e) => window.__dataEvents.push(...e.detail.paths));</script>`,
      "style.css": "h1 { color: rgb(200, 0, 0) }",
      "data.json": '{"n":1}',
      "sibling.js": "console.log('unused')",
    });
    await wheel(300, 300, 0, 900);
    await expect.poll(() => inDoc<number>(page, "scrollY")).toBe(900);
    await inDoc(page, "window.__first = true");
    // Text edit patches in place: same iframe window, same scroll position, zero writer pill, zero moved frames.
    const edited = await views(page, async () => {
      const changed = await agent("edit", {
        document: own.id,
        path: "index.html",
        edits: [{ oldText: "The last line.", newText: WRITTEN }],
      });
      expect(changed.ok, changed.text).toBe(true);
      await expect
        .poll(async () => (await inDoc<boolean>(page, "window.__first === true")) && (await shown()).includes(WRITTEN) && (await shows()))
        .toBe(true);
      expect(await inDoc<number>(page, "scrollY")).toBe(900);
      expect(await pill()).toBeNull();
    });
    expect(edited, "the agent's text change: no frame with another view, none without the page").toMatchObject({ moved: [], empty: 0 });
    // Second consecutive text edit also patches in place cleanly.
    const second = await agent("edit", {
      document: own.id,
      path: "index.html",
      edits: [{ oldText: WRITTEN, newText: `${WRITTEN} Twice.` }],
    });
    expect(second.ok, second.text).toBe(true);
    await expect.poll(async () => (await shown()).includes("Twice.") && (await shows())).toBe(true);
    expect(await inDoc<boolean>(page, "window.__first === true")).toBe(true);
    expect(await inDoc<number>(page, "scrollY"), "the second change in a row").toBe(900);
    // Polling fetch("data.json") past the resource timing buffer cap drains & clears the buffer instead of disabling
    // scoping: editing data.json emits `erga-files-changed` without reloading, and sibling.js is skipped too.
    await inDoc(
      page,
      `(() => { performance.setResourceTimingBufferSize(5); return Promise.all(Array.from({ length: 8 }, (_, i) => fetch("data.json?i=" + i).then((r) => r.text()))); })()`
    );
    const [dataEdit, sibEdit] = await Promise.all([
      agent("edit", {
        document: own.id,
        path: "data.json",
        edits: [{ oldText: '{"n":1}', newText: '{"n":2}' }],
      }),
      agent("edit", {
        document: own.id,
        path: "sibling.js",
        edits: [{ oldText: "unused", newText: "still-unused" }],
      }),
    ]);
    expect(dataEdit.ok, dataEdit.text).toBe(true);
    expect(sibEdit.ok, sibEdit.text).toBe(true);
    await expect.poll(() => inDoc<string[]>(page, "window.__dataEvents")).toContain("data.json");
    expect(await inDoc<boolean>(page, "window.__first === true"), "polled data.json & sibling.js edits did not reload").toBe(true);
    expect(await pill()).toBeNull();
    // Editing an inline <script> DOES reload cleanly so the new script runs, keeping scrollY and showing the writer pill.
    const scriptEdit = await agent("edit", {
      document: own.id,
      path: "index.html",
      edits: [{ oldText: "window.__scriptVer = 1;", newText: "window.__scriptVer = 2;" }],
    });
    expect(scriptEdit.ok, scriptEdit.text).toBe(true);
    await expect
      .poll(async () => !(await inDoc(page, "window.__first")) && (await inDoc<number>(page, "window.__scriptVer")) == 2 && (await shows()))
      .toBe(true);
    expect(await inDoc<number>(page, "scrollY"), "scroll preserved across script reload").toBe(900);
    await expect.poll(pill).toBe("Live viewer agent is writing…");
    // The person loads the tab again (⌘R): the page is out of sight until it is where it was.
    const again = await views(page, async () => {
      await page.reload();
      await expect.poll(async () => (await inDoc<number>(page, "scrollY")) == 900 && (await shows())).toBe(true);
    });
    expect(again.moved, "⌘R: no frame with another view").toEqual([]);
    expect(await inDoc<string>(page, "location.hash")).toBe("#place");
  });

  // The owner's open page stayed as it was until a reload by hand: the files' address of someone who can edit has no
  // version, and with a place in the address (#), the same address again only moved the page to its place. Then the
  // page loaded again for the stylesheet, and a canvas written by hand (its camera is its script's alone) lost its view.
  test("a canvas written by hand, moved, with a pane scrolled: an agent's change to its stylesheet shows in the page as it is, which loads nothing again; the tab loaded again keeps the pane's scroll", async () => {
    const pan = readFileSync(join(ROOT, "tests/e2e/fixtures/pan/index.html"), "utf8").replace(
      "</head>",
      `<link rel="stylesheet" href="style.css"></head>`
    );
    const own = await openOwn("Live board", {
      "index.html": pan,
      "style.css": "h2 { color: rgb(200, 0, 0) }",
      "other.html": "<!doctype html><title>Other</title><h1>Other</h1>",
    });
    const otherTab = await page.context().newPage();
    const otherHeard: string[] = [];
    otherTab.on("websocket", (ws) => {
      if (!/watch=view/.test(ws.url())) return;
      ws.on("framereceived", ({ payload }) => {
        const ver = /"type":"view","ver":"([^"]+)"/.exec(String(payload))?.[1];
        if (ver) otherHeard.push(ver);
      });
    });
    await openViewer(otherTab, `${s.root}${own.address}/other`);
    await expect.poll(() => inDoc<string>(otherTab, `document.body?.innerText ?? ""`)).toContain("Other");
    await expect.poll(() => otherHeard.length).toBeGreaterThan(0);
    const otherVerBefore = otherHeard.at(-1)!;
    await inDoc(otherTab, "window.__stay = true");
    await wheel(300, 300, -140, -110);
    await wheel(1100, 300, 0, 420);
    const view = () =>
      inDoc<unknown[]>(
        page,
        `[document.querySelector(".board").style.transform, document.querySelector(".side").scrollTop, location.hash, !!window.__first]`
      );
    await inDoc(page, "window.__first = true");
    await expect.poll(view).toEqual(["translate(140px, 110px)", 420, "#place", true]);
    const edited = await views(page, async () => {
      const changed = await agent("edit", { document: own.id, path: "style.css", edits: [{ oldText: "200, 0, 0", newText: "0, 0, 200" }] });
      expect(changed.ok, changed.text).toBe(true);
      await expect.poll(() => inDoc<string>(page, `getComputedStyle(document.querySelector("h2")).color`)).toBe("rgb(0, 0, 200)");
    });
    // The tab on other.html does not link style.css: it skips reloading and shows no writer pill.
    await expect.poll(() => otherHeard.at(-1)).not.toBe(otherVerBefore);
    expect(await inDoc<boolean>(otherTab, "window.__stay === true"), "other.html tab did not reload on unlinked CSS").toBe(true);
    expect(
      await otherTab.evaluate(() => {
        const e = document.getElementById("erga-writer");
        return e && !e.hidden ? e.textContent : null;
      }),
      "other.html tab shows no writer pill"
    ).toBeNull();
    await otherTab.close();
    expect(edited, "no frame with another view, none without the page").toMatchObject({ moved: [], empty: 0 });
    expect(await view(), "the same page: its camera, its pane, its place").toEqual(["translate(140px, 110px)", 420, "#place", true]);
    // Only the side pane scrolled. Both bars fade even though the page itself stayed at the top.
    expect(await inDoc<number>(page, "scrollY")).toBe(0);
    const slow = await fast(page);
    await expect.poll(() => barOpacity(page)).toEqual(["0.55", "0.55"]);
    await slow();
    // Loaded again by the person: Erga brings back what the browser holds (the pane's scroll, the address). The
    // board's camera is two variables of the page's script: it starts again (templates/AGENTS.md).
    await page.reload();
    await expect.poll(view).toEqual(["", 420, "#place", false]);
  });
});

/** What the music page fetches one time for each run of it: its scripts, its media, and what its inline script fetches. */
const FILES = ["page.js", "balls.js", "audio.m4a", "intro.m4a", "ran.txt"];
const times = (n: number) => Object.fromEntries(FILES.map((f) => [f, n]));
const WIDTH = 1300;

// The fixture (tests/e2e/fixtures/music) has the shape of a page of music widgets: an inline script, a module that imports
// another, a recording that it fetches and plays from a Blob, and an <audio> that loads its own.
journey("a document's page loads one time, for a reader and in the editor", () => {
  let page: Page, url: string, ed: Editor;
  /** How many times any frame of the tab asked for each of FILES, since the last `asked.clear()`. */
  const asked = new Map<string, number>();
  const count = () => Object.fromEntries(FILES.map((f) => [f, asked.get(f) ?? 0]));
  /** A mark that the page's run carries (its own global): the same page, not loaded again. */
  const mark = () => docFrame(page)!.evaluate(() => ((window as any).__run ??= Math.random()));
  /** The editor is up, on the page and in the tab. */
  const up = async () => {
    await ed.loaded();
    await ed.settle();
  };
  let bangs = "";
  /** A typed character reaches the room: the editor is up, and all that loads with the page has loaded. */
  const typed = async () => {
    await up();
    await ed.clickEnd("h1");
    await ed.type("!");
    bangs += "!";
    await expect.poll(() => ed.source()).toContain(`<h1>Visualizing music${bangs}</h1>`);
  };
  /** Opens the document in the editor from another page, or loads it again there, until `ready`: what the tab painted. */
  const open = async (how: "load" | "reload", at: Spot, ready: () => Promise<void>, address = url) => {
    if (how == "load") await page.goto("about:blank");
    asked.clear();
    return painted(page, at, async () => {
      if (how == "load") await page.goto(`${address}?edit`);
      else await page.reload();
      await ready();
    });
  };
  /** What the browser keeps, set on the document's page; the panel's value, for this document (it keeps its own). */
  const keep = (kept: Record<string, unknown>) => () =>
    page.evaluate((kept) => {
      const doc = document.querySelector<HTMLMetaElement>('meta[name="erga-doc"]')!.content;
      for (const [k, v] of Object.entries(kept))
        localStorage.setItem(k == "erga:agent:v1" ? `${k}:${doc}` : k, typeof v == "string" ? v : JSON.stringify(v));
    }, kept);

  // Three copies ran the page: the viewer's own, the frame's host page's, and the editor's.
  test("a reader's page loads one time, and the pencil loads nothing of the page again", async ({ tab }) => {
    page = tab.page;
    // (Strict: a copy that tried to run the scripts and was refused would say so in the console.)
    tab.strict = true;
    const doc = await s.fixture("music");
    url = doc.address;
    ed = editor(page, { address: url, dir: doc.dir, file: `${doc.dir}/index.html` });
    // (Routed: with a route the tab takes nothing from the cache, so each run of the page asks again. Only FILES: the
    // tab's other requests go on without a stop in the test. Not Erga's service worker's requests.)
    await page.context().route(
      (u) => FILES.some((f) => u.pathname.endsWith(`/${f}`)),
      (r) => r.continue()
    );
    page.context().on("request", (r) => {
      if (r.serviceWorker() || r.headers()["x-erga-keep"] || r.headers()["x-erga-parent-fetch"]) return;
      const f = FILES.find((n) => new URL(r.url()).pathname.endsWith(`/${n}`));
      if (f) asked.set(f, (asked.get(f) ?? 0) + 1);
    });
    await watch(page);
    await openViewer(page, url, { width: WIDTH, height: 800 });
    await expect.poll(() => viewing(page)).toBe(true);
    await expect.poll(count).toEqual(times(1));
    const run = await mark();
    await pressOn(page, ".erga-edit-button");
    await typed();
    expect(await mark(), "the same page").toBe(run);
    expect(count(), "the viewer, then the editor").toEqual(times(1));
    expect(await moved(page, { l: 0, r: WIDTH }), "the document's frame moved on the way into the editor").toEqual([]);
  });

  /**
   * `again`: loaded again in the editor, then out and back in by the pencil, too: beside a pane at the right. (At the
   * left it is the mirror of that, and the last step takes the pencil into the editor beside it; with no pane the frame
   * is the whole window, as on the first step's way in by the pencil: there it is only loaded again, `reload`.)
   */
  const CASES: { what: string; set: () => Promise<unknown>; want: Spot; agent: boolean; again: boolean; reload?: boolean }[] = [
    // The agent open at the left, 380px wide, 16px from the window's edge and from the document.
    { what: "the agent open", set: keep({ "erga:agent:v1": "open" }), want: { l: 16 + 380 + 16, r: WIDTH }, agent: true, again: false },
    {
      what: "the agent open at the right",
      set: keep({ "erga:agent:v1": "open", "erga:layout:v1": { order: ["doc", "agent"], agentWidth: 520 } }),
      want: { l: 0, r: WIDTH - 16 - 520 - 16 },
      agent: true,
      again: true,
    },
    {
      what: "the agent closed by its close button",
      set: async () => {
        await pressOn(page, "#agent-close");
        await expect
          .poll(() =>
            page.evaluate(() =>
              localStorage.getItem(`erga:agent:v1:${document.querySelector<HTMLMetaElement>('meta[name="erga-doc"]')!.content}`)
            )
          )
          .toBe("closed");
      },
      want: { l: 0, r: WIDTH },
      agent: false,
      again: false,
      reload: true,
    },
  ];
  for (const { what, set, want, agent, again, reload } of CASES) {
    // The document showed across the window, then slid beside the panel; and the page ran three times.
    test(`${what}: opened in the editor, the document is where it stays from the first frame, and the page's scripts run one time`, async () => {
      await set();
      still(await open("load", want, typed), want, `${what}, load`);
      expect(await page.evaluate(() => document.body.classList.contains("agent-open")), "the panel as kept").toBe(agent);
      expect(count(), `${what}: opened in the editor`).toEqual(times(1));
      // The page that ran is the one that the editor is on: its widget drew.
      expect(
        await docFrame(page)!.evaluate(() => {
          const c = document.getElementById("balls") as HTMLCanvasElement;
          return c
            .getContext("2d")!
            .getImageData(0, 0, c.width, c.height)
            .data.some((v, i) => i % 4 == 3 && v > 0);
        }),
        "the widget drew"
      ).toBe(true);
      if (reload) {
        still(await open("reload", want, up), want, `${what}, reload`);
        expect(count(), `${what}: loaded again in the editor`).toEqual(times(1));
      }
    });

    if (again)
      test(`${what}: loaded again in the editor, the same; out of the editor and back in by the pencil, it is the same page where it was`, async () => {
        still(await open("reload", want, up), want, `${what}, reload`);
        const run = await mark();
        await pressOn(page, "#btn-edit");
        await expect.poll(() => viewing(page)).toBe(true);
        expect(new URL(page.url()).search, "the viewer's address").toBe("");
        await pressOn(page, ".erga-edit-button");
        await typed();
        expect(new URL(page.url()).search, "the editor's address").toBe("?edit");
        expect(await mark(), "the same page").toBe(run);
        expect(count(), `${what}: loaded again, then out of the editor and back`).toEqual(times(1));
        expect(await moved(page, want), "the document's frame moved on the way out or in").toEqual([]);
      });
  }

  test("a document zoomed in the editor shows at its zoom from the first frame", async () => {
    // (A page of text alone: the music page draws its widget after its first frame.)
    const light = (await s.fixture("top/light")).address;
    await page.evaluate((doc) => localStorage.setItem(`erga:zoom:v2:${doc}:index.html`, "1.5"), await idOf(light));
    const want = { l: -WIDTH / 4, r: (WIDTH * 5) / 4 };
    const r = await open("load", want, up, light);
    // (Zoomed in the editor, the page keeps its width and is magnified, in the middle.)
    still(r, want, "zoomed, load");
    expect(r.scales.length, "the frame showed").toBeGreaterThan(0);
    expect([...new Set(r.scales)], "the frame's scale").toEqual([1.5]);
  });

  // The grip was the editor's alone: viewing, the pane's edge took no drag. (And without the rule for a drag in
  // client/styles/agent.css, the pane, the document and the bars ease 560 ms behind the pointer.)
  test("viewing, a drag of the agent pane's inner edge resizes it, and the document and the bars move with it on every frame; a reload and the editor keep the width, and the document stays where it is", async () => {
    await page.evaluate(
      (doc) => {
        localStorage.setItem(`erga:agent:v1:${doc}`, "open");
        localStorage.setItem("erga:layout:v1", JSON.stringify({ order: ["agent", "doc"], agentWidth: 380 }));
      },
      await idOf(url)
    );
    // (Away from the pencil: the pointer on it starts the editor, out of sight.)
    await page.mouse.move(WIDTH / 2, 400);
    await page.goto(url);
    await expect.poll(() => viewing(page)).toBe(true);
    await expect.poll(() => page.locator(".agent-resize").count()).toBe(1);
    // The pane's inner edge, the document's frame and the breadcrumbs' bar, on every frame of a drag by 120px.
    const x = 16 + 380 + 3;
    await page.mouse.move(x, 400);
    await page.mouse.down();
    await expect.poll(() => page.evaluate(() => document.body.classList.contains("layout-resizing"))).toBe(true);
    await page.evaluate(() => {
      const w = window as any;
      w.__edges = [];
      (function log() {
        if (!w.__edges) return;
        const left = (sel: string, side: "left" | "right" = "left") =>
          Math.round(document.querySelector(sel)!.getBoundingClientRect()[side]);
        w.__edges.push([left("#agent .agent-glass", "right"), left("#frame"), left(".erga-crumbs.erga-bar")]);
        requestAnimationFrame(log);
      })();
    });
    for (let i = 1; i <= 8; i++) {
      await page.mouse.move(x + i * 15, 400);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
    }
    const edges = await page.evaluate(() => {
      const w = window as any,
        e = w.__edges as number[][];
      w.__edges = null;
      return e;
    });
    await page.mouse.up();
    expect(new Set(edges.map((e) => e[0])).size, "the frames of the drag show the pane at more than 5 widths").toBeGreaterThan(5);
    expect(
      edges.filter(([pane, frame, crumbs]) => frame != pane + 16 || crumbs != pane + 14),
      "frames where the document is not 16px, or the breadcrumbs' bar not 14px, from the pane's edge"
    ).toEqual([]);
    const want = { l: 16 + 500 + 16, r: WIDTH };
    const kept = () => page.evaluate(() => JSON.parse(localStorage.getItem("erga:layout:v1")!).agentWidth);
    await expect.poll(kept).toBe(500);
    // Loaded again: the same width from the first frame.
    still(
      await painted(page, want, async () => {
        await page.reload();
        await expect.poll(() => viewing(page)).toBe(true);
      }),
      want,
      "viewing, loaded again"
    );
    // Into the editor: the pane as wide, with its one grip, and the document where it was.
    await pressOn(page, ".erga-edit-button");
    await up();
    expect(await page.evaluate(() => document.getElementById("agent")!.getBoundingClientRect().width), "the pane, editing").toBe(500);
    expect(await page.locator(".agent-resize").count(), "one grip").toBe(1);
    expect(await moved(page, want), "the document's frame moved on the way into the editor").toEqual([]);
  });
});
