// Two journeys that tests/e2e/viewer/reader.e2e.ts held, moved here whole when it reached the size limit: the editor's on
// and off in the tab's history (one Back leaves the page, however often the pencil was pressed), and the band over a
// page whose text starts at its top edge. And a page that comes made from the text before an edit the room has. (An
// editor slow to start, and the document's zoom: slow-start.e2e.ts and zoom.e2e.ts.)
//
// V3, budget 5 s (tests/e2e/budget.ts). The risk it covers: The pencil or ⌘⇧E adds an entry to the tab's history, so
// one Back does not leave the page, or Forward does not come back to it. The bars hide a page's text, or the band over
// it has another colour; a closed connection to the pages origin does not recover. A page made from the text before an
// edit that the room has loads again in a new frame, and the reader's place goes. On a phone, a page opened shows its
// name in the breadcrumbs twice, a few letters in and then at their start.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { holdLoads, holdRoomSockets } from "../helpers/hold";
import { clickInPage, clickOn, pointerOnPage, pressOn } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import { asTester, fixtureWith, soon } from "../shell/shell";
import { diff, layout, layoutOk, type Layout } from "./band";
import { docFrame, docShows, editorUp, inDoc, openViewer, site, styled, viewing, where } from "./viewer";

const s = await servers.main();

journey("the editor's on and off in a reader's history", () => {
  let page: Page, doc: Awaited<ReturnType<typeof site>>;

  test("a post, its link to the blog, then the pencil: the blog in the editor, and the viewer did not load again", async ({ tab }) => {
    page = tab.page;
    tab.strict = true;
    doc = await site(s);
    await openViewer(page, `${doc.address}/blog/spring-migration`);
    await expect.poll(async () => (await styled(page))?.h1).toBe("Spring migration");
    await page.evaluate(() => {
      (window as any).__same = true;
    });
    await clickInPage(page, page.frameLocator("#frame").getByRole("link", { name: "Blog", exact: true }));
    await expect.poll(async () => `${await where(page)} ${(await styled(page))?.h1}`).toBe(`${doc.path}/blog The blog`);
    await clickOn(page, ".erga-edit-button");
    await expect.poll(async () => `${await where(page)} ${await editorUp(page)}`).toBe(`${doc.path}/blog?edit true`);
  });

  // Before, each press of the pencil was a new entry: Back went through /blog?edit and /blog, one press for each.
  test("the pencil and ⌘⇧E add no entry: one Back shows the page before; the viewer does not load again", async () => {
    const at = (to: string) =>
      expect.poll(async () => `${await where(page)} ${(await styled(page))?.h1} ${await viewing(page)}`).toBe(doc.path + to);
    await pressOn(page, "#btn-edit");
    await at("/blog The blog true");
    await expect.poll(() => page.getAttribute(".erga-edit-button", "aria-pressed")).toBe("false");
    await page.keyboard.press("ControlOrMeta+Shift+e");
    await expect.poll(async () => `${await where(page)} ${await editorUp(page)}`).toBe(`${doc.path}/blog?edit true`);
    await page.keyboard.press("ControlOrMeta+Shift+e");
    await at("/blog The blog true");
    await page.evaluate(() => history.back());
    await at("/blog/spring-migration Spring migration true");
    await page.evaluate(() => history.forward());
    await at("/blog The blog true");
    expect(await page.evaluate(() => (window as any).__same)).toBe(true);
  });

  // Pete, on a phone: a page other than the document's own, opened, showed its name twice in the breadcrumbs, first a
  // few letters in, after the document's crumb, then at their start (.no-up came a frame after the crumb).
  test("on a phone, a page opened from the document's own: its name shows once, where it stays", async () => {
    await openViewer(page, doc.address, { width: 390, height: 844 });
    await clickOn(page, ".erga-here.erga-tree-btn");
    const row = '#erga-tree .et-row[data-path="about.html"]';
    await until(() => page.evaluate((r) => !!document.querySelector(r), row), 5000, "the pages open");
    // Each painted frame of the page the row opens (it loads the tab), until its name has stayed 20 frames: the
    // breadcrumbs' words in sight (not a dropped crumb's: client/inline/bars.css), and where each starts.
    await page.addInitScript(() => {
      const w = window as any;
      if (w.top != w || !sessionStorage.getItem("crumbs")) return;
      sessionStorage.removeItem("crumbs");
      w.__crumbs = [];
      let same = 0;
      (function log() {
        const seen = [...document.querySelectorAll<HTMLElement>(".erga-crumbs > * > span")]
          .filter((s) => s.checkVisibility() && s.parentElement!.getBoundingClientRect().width > 1)
          .map((s) => `${s.textContent!.trim()} at ${Math.round(s.getBoundingClientRect().left)}`)
          .join(", ");
        const last = w.__crumbs.at(-1);
        same = last == seen && seen.includes("About us") ? same + 1 : 0;
        if (last != seen) w.__crumbs.push(seen);
        if (same < 20) requestAnimationFrame(log);
        else w.__shown = w.__crumbs;
      })();
    });
    await page.evaluate(() => sessionStorage.setItem("crumbs", "1"));
    await clickOn(page, row);
    await expect.poll(async () => (await styled(page))?.h1).toBe("About us");
    const shown = (await until(() => page.evaluate(() => (window as any).__shown as string[] | undefined), 5000, "the name stays"))!;
    const named = shown.filter((f) => f.includes("About us"));
    expect(named, `the breadcrumbs, frame by frame: ${JSON.stringify(shown)}`).toEqual([named.at(-1)]);
    // (The document's crumb shows too where the bar's buttons fold into More: client/common/quick.ts.)
    expect(named[0]).toMatch(/(^|, )About us at \d+$/);
  });
});

// The pages of tests/e2e/fixtures/top: their first line sits at the page's very top edge, where the controls once covered it.
journey("the band over a page whose text starts at its top edge", () => {
  let page: Page;
  /** Opens the page at 1200px: no control covers its text, the controls sit above its first line, the band has its colour. */
  async function band(name: "gradient" | "light", tone: "light" | "dark") {
    await openViewer(page, (await s.fixture(`top/${name}`)).address);
    await docShows(page, "A ");
    // Settled: the controls have come in and the band has its colour.
    let last: Layout | null = null;
    await until(async () => layoutOk((last = await layout(page)), tone), 5000, "the band and the controls settle").catch(() => {});
    const l = last!;
    expect(l.controls, "found the controls").toBeGreaterThanOrEqual(2);
    expect(l.text, "found the document's first line").toBeGreaterThanOrEqual(3);
    expect(l.overlaps, "controls that cover the document's text").toEqual([]);
    expect(l.lowest, "the controls sit above the document's first line").toBeLessThanOrEqual(l.top);
    expect(diff(l.band, l.edge), `the band (${l.band}) is the document's colour at its top edge (${l.edge})`).toBeLessThanOrEqual(12);
    expect(diff(l.band2, l.edge), `the band beside the document (${l.band2}) too`).toBeLessThanOrEqual(12);
    expect(l.tone).toBe(tone);
  }

  test("a gradient page, viewing: no control covers the text; the band is the page's colour; the controls are light", async ({ tab }) => {
    page = tab.page;
    tab.strict = true;
    await band("gradient", "dark");
    // Was a bug (a release run on GitHub): a viewer whose script comes up after the page asks the page for its state
    // again. The page said its colour again and not its seat. Start with the wrong seat for this page: even with
    // min-height: 100vh it allows scrolling, so its frame should reach the top.
    await page.evaluate(() => document.documentElement.classList.add("erga-fills"));
    await inDoc(page, `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(1))))`);
    await page.evaluate(() => (window as unknown as { ergaFrames: { send(m: unknown): void } }).ergaFrames.send({ type: "erga-sync" }));
    await soon(() => page.locator("#frame").evaluate((el) => el.getBoundingClientRect().top)).toBe(0);
  });

  test("a light page, viewing: no control covers the text; the band is the page's colour; the controls are dark", async () => {
    await band("light", "light");
  });

  // At the height of the text, the frame moved below the bars, found the text too tall and moved back, every frame.
  test("resizing through the height of the text leaves its first line still", async () => {
    const frame = docFrame(page)!;
    const fit = await frame.evaluate(() => document.body.offsetHeight);
    const { width, height } = page.viewportSize()!;
    async function still(h: number, scroll: number) {
      const positions = await frame.evaluate(async () => {
        const first = document.querySelector(".top")!;
        const seen = [];
        for (let i = 0; i < 4; i++) {
          await new Promise(requestAnimationFrame);
          seen.push([innerHeight, first.getBoundingClientRect().top, scrollY]);
        }
        return seen;
      });
      expect(positions).toEqual(Array(4).fill([h, 56 - scroll, scroll]));
    }
    for (const h of [fit + 1, fit, fit - 1, fit, fit - 80]) {
      await page.setViewportSize({ width, height: h });
      await frame.waitForFunction((height) => innerHeight == height, h);
      await still(h, 0);
    }
    // A page that locks scrolling while a menu is open keeps the reader's place.
    for (const scroll of [0, 32]) {
      if (scroll) {
        await pointerOnPage(page, width / 2, fit / 2);
        await page.mouse.wheel(0, scroll);
        await frame.waitForFunction((y) => scrollY == y, scroll);
      }
      await frame.evaluate(() => (document.body.style.overflow = "hidden"));
      await still(fit - 80, scroll);
      await frame.evaluate(() => (document.body.style.overflow = ""));
    }
    await page.setViewportSize({ width, height });
  });

  test("a page at rest checks nothing; a change of its colour, its styles or its hash reaches the viewer", async () => {
    // What the viewer hears from the page.
    await page.evaluate(() => {
      const w = window as any;
      w.__said = [];
      addEventListener("message", (e) => {
        if (e.data?.type == "erga-band") w.__said.push(e.data.color);
        if (e.data?.type == "erga-hash") w.__said.push(e.data.hash);
      });
    });
    const said = () => page.evaluate(() => (window as any).__said as string[]);
    // The styles that the page's script computes, counted.
    await inDoc(
      page,
      `(() => { window.__styles = 0; const real = window.getComputedStyle; window.getComputedStyle = function (...a) { window.__styles++; return real.apply(this, a); }; return 1; })()`
    );
    /** At rest: the count is the same over 10 of the page's frames (each check of the old loop computed a style, on every frame). */
    const atRest = () =>
      expect
        .poll(() =>
          inDoc<boolean>(
            page,
            `new Promise((done) => { const was = window.__styles; let n = 0; (function frame() { if (++n < 10) requestAnimationFrame(frame); else done(window.__styles == was); })(); })`
          )
        )
        .toBe(true);
    await atRest();
    await inDoc(page, `(document.documentElement.style.background = "rgb(1, 2, 3)", 1)`);
    await expect.poll(said).toContain("rgb(1, 2, 3)");
    // A stylesheet that comes later, anywhere in the page.
    await inDoc(page, `(document.body.insertAdjacentHTML("beforeend", "<style>html { background: rgb(4, 5, 6) !important }</style>"), 1)`);
    await expect.poll(said).toContain("rgb(4, 5, 6)");
    // A colour that changes over time is followed to its end.
    await inDoc(
      page,
      `(document.body.insertAdjacentHTML("beforeend", "<style>html { transition: background-color 0.3s; background: rgb(7, 8, 9) !important }</style>"), 1)`
    );
    await expect.poll(said).toContain("rgb(7, 8, 9)");
    // The page's place, set with no event of its own.
    await inDoc(page, `(history.replaceState(null, "", "#part-2"), 1)`);
    await expect.poll(said).toContain("#part-2");
    await atRest();
  });

  // A dropped connection to the pages origin (net::ERR_CONNECTION_CLOSED) used to swap Chrome's error page over a
  // working frame on reload, or leave an initial load stuck on Chrome's error page until a manual reload.
  test("a closed connection to the pages origin recovers on reload and shows Erga's own Try again on initial load", async ({ tab }) => {
    const fastTimers = () => {
      const real = window.setTimeout;
      window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) =>
        real(fn, ms == 600 || ms == 1400 ? 20 : ms, ...args)) as typeof setTimeout;
    };
    await page.addInitScript(fastTimers);
    await page.evaluate(fastTimers);

    let mode: "pass" | "dropOnce" | "dropAll" = "pass";
    let hits = 0;
    await page.context().route(/\/d\/[^/]+\/files\/index\.html/, (route) => {
      if (mode == "pass") return route.continue();
      hits++;
      if (mode == "dropOnce") {
        mode = "pass";
        return route.abort("connectionclosed");
      }
      return route.abort("connectionclosed");
    });

    // 1. Live reload: a single closed connection retries automatically and loads the updated frame.
    mode = "dropOnce";
    await page.evaluate(() => (window as any).ergaFrames.reload("?erga-v=retry1"));
    await expect.poll(() => hits).toBe(1);
    await expect.poll(() => page.frames().filter((f) => f != page.mainFrame()).length).toBe(1);
    await expect.poll(() => docFrame(page)?.url() ?? "").toContain("erga-v=retry1");

    // 2. Live reload with persistent closed connections: aborts swap and keeps the working frame intact.
    hits = 0;
    mode = "dropAll";
    await page.evaluate(() => (window as any).ergaFrames.reload("?erga-v=dead"));
    await expect.poll(() => hits).toBe(3);
    await expect.poll(() => page.frames().filter((f) => f != page.mainFrame()).length).toBe(1);
    expect(docFrame(page)?.url()).toContain("erga-v=retry1");

    // 3. Initial boot with persistent closed connections (no offline cache): shows Erga's own recovery alert (never
    //    Chrome's error page), and clicking Try again once the connection returns loads the document.
    await page.evaluate(() => caches.delete("erga-offline-v1"));
    const here = page.url().split("#")[0];
    await page.goto(here);
    const alert = page.locator(".erga-frame-failed");
    await expect.poll(() => alert.isVisible()).toBe(true);
    expect(await page.evaluate(() => getComputedStyle(document.getElementById("frame")!).opacity)).toBe("0");
    mode = "pass";
    await pressOn(page, ".erga-frame-failed button");
    await expect.poll(() => alert.count()).toBe(0);
    await expect.poll(() => inDoc<string>(page, `document.body?.innerText ?? ""`)).toBeTruthy();
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.getElementById("frame")!).opacity)).toBe("1");

    tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/ERR_CONNECTION_CLOSED|ERR_FAILED|status of 502/.test(e)));
  });
});

// Pete's (10 Dec): a long page opened in the editor while someone edits it. The page came made from the text before
// an edit that reached the room as it loaded: the editor loaded it again in a new frame, a few seconds in, and the
// reader's place went with it. Now the editor takes the page as it came, and the room's text in place.
journey("a page that comes made from the text before the room's", () => {
  test("an edit lands as the page loads, and the reader scrolls: the editor shows the room's text in the same page, and the place holds", async ({
    tab,
  }) => {
    const page = tab.page;
    // (The editor's timers at ten times real time: with the start held, its welcome says "The document is still
    // opening" over the page after 3 s of theirs, client/shell/opening.ts. At the tests' tenth, 0.3 s: a pointer that
    // came later, under load, was on the welcome, not the page, twice in the gate on 2026-12-12.)
    await asTester(page, 10);
    const { dir, address } = await fixtureWith(s, "long", {});
    // The editor's start and its socket wait: the page shows, made from the text as it is now.
    const start = await holdLoads(page, /\/api\/start\b/);
    const sockets = await holdRoomSockets(page);
    await page.goto(`${address}?edit`, { waitUntil: "commit" });
    const frame = (await until(
      async () => {
        const f = docFrame(page);
        const up = await f?.evaluate(() => document.readyState == "complete" && !!document.getElementById("p41")).catch(() => false);
        return up ? f! : null;
      },
      10_000,
      "the page shows"
    ))!;
    const box = await page.evaluate(() => document.getElementById("frame")!.getBoundingClientRect().toJSON());
    await pointerOnPage(page, box.left + box.width / 2, box.top + 400);
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 200);
    let y = -1;
    await until(
      async () => {
        const was = y;
        y = await frame.evaluate(() => new Promise<number>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(scrollY)))));
        return was == y;
      },
      5000,
      "the scroll rests"
    );
    expect(y).toBeGreaterThan(600);
    // Someone's edit, near the top, reaches the room now.
    const text = readFileSync(join(dir, "index.html"), "utf8");
    const edited = text.replace("<h1>Long notes</h1>", "<h1>Long notes, edited</h1>");
    expect((await runTool(s.root, "write", { document: await idOf(address), files: { "index.html": edited } })).error).toBeUndefined();
    await until(async () => (await fetch(`${address}/doc/index.html`).then((r) => r.text())) == edited, 5000, "the room has the edit");
    // Each frame the page paints, its place, from here on.
    await frame.evaluate(() => {
      const w = window as any;
      w.__places = [];
      (function log() {
        w.__places.push(scrollY);
        requestAnimationFrame(log);
      })();
    });
    start.release();
    await sockets.open();
    await until(() => editorUp(page), 10_000, "the editor starts");
    await soon(() => frame.evaluate(() => document.querySelector("h1")!.textContent).catch(() => "a new frame")).toBe("Long notes, edited");
    const places = await frame.evaluate(
      () =>
        new Promise<number[]>((r) => {
          let n = 20;
          const f = () => (--n ? requestAnimationFrame(f) : r((window as any).__places));
          f();
        })
    );
    expect(docFrame(page), "the same page").toBe(frame);
    expect(places.length).toBeGreaterThan(20);
    expect(
      places.filter((p) => Math.abs(p - y) > 1),
      "every frame shows the place"
    ).toEqual([]);
    expect(await page.evaluate(() => document.querySelectorAll("iframe#frame").length)).toBe(1);
  });
});
