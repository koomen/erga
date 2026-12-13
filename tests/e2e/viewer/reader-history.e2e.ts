// Two journeys that tests/e2e/viewer/reader.e2e.ts held, moved here whole when it reached the size limit: the editor's on
// and off in the tab's history (one Back leaves the page, however often the pencil was pressed), and the band over a
// page whose text starts at its top edge. And a page that comes made from the text before an edit the room has. And the
// document's zoom in the viewer, moved here whole when reader.e2e.ts reached the size limit again: the keys, a pinch, the
// level's menu with Fit, and two fingers on a touch screen.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { holdLoads, holdRoomSockets } from "../helpers/hold";
import { clickInPage, clickOn, pointerOnPage } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import { asTester, fixtureWith, soon } from "../shell/shell";
import { diff, layout, layoutOk, type Layout } from "./band";
import { stillAfter } from "./frames";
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
    await page.locator("#btn-edit").click();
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
    expect(named[0]).toMatch(/^About us at \d+$/);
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
    // again. The page said its colour again and not its seat: its frame stayed under the controls, which covered its
    // first line. (As that viewer: no seat yet, and its ask once the page has measured itself in its frame as it is.)
    await page.evaluate(() => document.documentElement.classList.remove("erga-fills"));
    await inDoc(page, `new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(1))))`);
    await page.evaluate(() => (window as unknown as { ergaFrames: { send(m: unknown): void } }).ergaFrames.send({ type: "erga-sync" }));
    await until(async () => layoutOk(await layout(page), "dark"), 5000, "the page says its seat again");
  });

  test("a light page, viewing: no control covers the text; the band is the page's colour; the controls are dark", async () => {
    await band("light", "light");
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
    await alert.getByRole("button", { name: "Try again" }).click();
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

// The editor slow to start: no cover over the page the reader reads, but a note by the pencil, 0.5 s after the editor
// was asked for, until it runs (Pete's choice, 2026-12-12). Before, the editor's welcome covered the page after 3 s.
journey("an editor slow to start", () => {
  /** When (ms after the tab's start) the note first showed, and its words then. */
  const noteSeen = (page: Page) => page.evaluate(() => (window as any).__noteAt as [number, string] | undefined);
  const watchNote = (page: Page) =>
    page.addInitScript(() => {
      if (window.top != window) return;
      new MutationObserver(() => {
        const n = document.querySelector<HTMLElement>(".erga-start-note");
        if (n?.checkVisibility() && !(window as any).__noteAt) (window as any).__noteAt = [performance.now(), n.textContent];
      }).observe(document, { subtree: true, childList: true, attributes: true });
    });

  test("its page's script held: the page reads, a note says the editor is loading from 0.5 s, and it goes as the editor runs", async ({
    tab,
  }) => {
    const page = tab.page;
    await asTester(page);
    await watchNote(page);
    const { address } = await fixtureWith(s, "long", {});
    const script = await holdLoads(page, /\/erga\/room\.js/);
    await page.goto(`${address}?edit`, { waitUntil: "commit" });
    await until(() => noteSeen(page), 10_000, "the note");
    const [at, words] = (await noteSeen(page))!;
    expect(words).toBe("Loading the editor...");
    expect(at, "not before 0.5 s").toBeGreaterThanOrEqual(500);
    // Nothing covers the page: the wheel scrolls it.
    const frame = (await until(() => docFrame(page), 5000, "the page"))!;
    const box = await page.evaluate(() => document.getElementById("frame")!.getBoundingClientRect().toJSON());
    await pointerOnPage(page, box.left + box.width / 2, box.top + 400);
    await page.mouse.wheel(0, 300);
    await soon(() => frame.evaluate(() => scrollY)).toBeGreaterThan(100);
    expect(await page.locator(".erga-start-note").isVisible()).toBe(true);
    script.release();
    await until(() => editorUp(page), 10_000, "the editor runs");
    await soon(() => page.locator(".erga-start-note").isVisible()).toBe(false);
  });

  test("a start that is quick (the editor ahead, from the pointer on the pencil): no note shows, not for a moment", async ({ tab }) => {
    const page = tab.page;
    await asTester(page);
    await watchNote(page);
    const { address } = await fixtureWith(s, "long", {});
    await openViewer(page, address);
    await page.locator(".erga-edit-button").hover();
    await until(() => page.evaluate(() => document.body.classList.contains("erga-editor-ready")), 10_000, "the editor ahead");
    await clickOn(page, ".erga-edit-button");
    await until(() => editorUp(page), 10_000, "the editor runs");
    // (Past the note's 0.5 s from the press.)
    const t = Date.now();
    await until(() => Date.now() - t > 600, 2000, "0.6 s");
    expect(await noteSeen(page)).toBeUndefined();
  });

  // The editor off (the pencil): its page says so, so the note waits for its editor again on the way back in, if that is
  // slow (client/common/start-note.ts). The merger's N6: the page didn't say so, and a slow way back showed no note. (A
  // slow way back is the page's own join, which no hold here makes slow: the step checks the page's word itself.)
  test("the editor off: its page says that its editor is off, as it said it was on", async ({ tab }) => {
    const page = tab.page;
    await asTester(page);
    await page.addInitScript(() => {
      if (window.top != window) return;
      const said: boolean[] = ((window as any).__on = []);
      addEventListener("message", (e) => e.data?.type == "erga-on" && said.push(e.data.on));
    });
    const { address } = await fixtureWith(s, "long", {});
    await page.goto(`${address}?edit`);
    await until(() => editorUp(page), 10_000, "the editor runs");
    const said = () => page.evaluate(() => (window as any).__on as boolean[]);
    expect(await said()).toEqual([true]);
    await page.locator("#btn-edit").click();
    await soon(said).toEqual([true, false]);
  });

  // The pencil on, off and on again while the editor's code is on its way: the note waits half a second from the last
  // press, and its reload a minute after it, not after the first (the merger's N13: the first press's timer, run again in
  // the wait it found, showed it early).
  test("the pencil on, off and on again as the editor loads: the note shows half a second after the last press", async ({ tab }) => {
    const page = tab.page;
    // (The editor's timers at a hundredth: its minute, before the note offers a reload, is 600 ms.)
    await asTester(page, 0.01);
    await page.addInitScript(() => {
      if (window.top != window) return;
      const w = window as any;
      w.__presses = [];
      document.addEventListener(
        "click",
        (e) => (e.target as Element).closest?.(".erga-edit-button") && w.__presses.push(performance.now()),
        true
      );
      new MutationObserver(() => {
        if (!w.__lastNoteAt && document.querySelector(".erga-start-note")) w.__lastNoteAt = performance.now();
        if (!w.__reloadAt && document.querySelector(".erga-start-note button")) w.__reloadAt = performance.now();
      }).observe(document, { subtree: true, childList: true });
    });
    const { address } = await fixtureWith(s, "long", {});
    const script = await holdLoads(page, /\/erga\/room\.js/);
    await openViewer(page, address);
    const since = () => page.evaluate(() => performance.now() - (window as any).__presses[0]);
    await clickOn(page, ".erga-edit-button");
    await clickOn(page, ".erga-edit-button");
    // (The first press's half second is well under way.)
    await until(async () => (await since()) > 250, 2000, "a moment after the first press");
    await clickOn(page, ".erga-edit-button");
    await until(() => page.evaluate(() => (window as any).__lastNoteAt), 5000, "the note");
    const [presses, at] = await page.evaluate(
      () => [(window as any).__presses as number[], (window as any).__lastNoteAt as number] as const
    );
    expect(presses).toHaveLength(3);
    expect(at - presses[2], "the note, from the last press").toBeGreaterThanOrEqual(500);
    await until(() => page.evaluate(() => (window as any).__reloadAt), 5000, "the reload");
    const reload = await page.evaluate(() => (window as any).__reloadAt as number);
    expect(reload - presses[2], "the reload, from the last press").toBeGreaterThanOrEqual(600);
    script.release();
    await until(() => editorUp(page), 10_000, "the editor runs");
  });
});

/** The zoom's controls as a person sees them: the level in the bar, the corner's, the menu, what a screen reader hears. */
const zoomParts = (page: Page) => ({
  scale: () => page.evaluate(() => (window as any).ergaFrames.scale() as number),
  /** A level (or "fit") from the menu that the level in the bar (or `from`) opens. */
  pick: async (l: number | "fit", from = "#btn-zoom") => {
    await clickOn(page, from);
    await clickOn(page, `#zoom-menu [data-level="${l}"]`);
  },
  level: () =>
    page.evaluate(() => {
      const b = document.getElementById("btn-zoom");
      return b?.checkVisibility() ? b.textContent : null;
    }),
  pill: () =>
    page.evaluate(() => {
      const b = document.getElementById("zoom-pill");
      return b?.checkVisibility() ? b.textContent : null;
    }),
  menu: () => page.evaluate(() => document.getElementById("zoom-menu")?.checkVisibility() ?? false),
  said: () => page.evaluate(() => document.getElementById("zoom-said")?.textContent),
  /** The menu's items, as it shows them, the checked one marked. */
  items: () =>
    page.evaluate(() =>
      [...document.querySelectorAll("#zoom-menu [role=menuitemradio]")].map(
        (b) => b.textContent! + (b.getAttribute("aria-checked") == "true" ? " ✓" : "")
      )
    ),
  /** The page's text across, drawn, less its place's width less 48 px (24 at each side): 0 when it fits. */
  fitGap: async () => {
    const text = (await inDoc<number>(
      page,
      `(() => { const r = [...document.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, blockquote")].map((e) => e.getBoundingClientRect()).filter((q) => q.width); return Math.max(...r.map((q) => q.right)) - Math.min(...r.map((q) => q.left)); })()`
    ))!;
    const { scale, w } = await page.evaluate(() => ({
      scale: (window as any).ergaFrames.scale() as number,
      w: document.getElementById("frame")!.offsetWidth,
    }));
    // (Not -0.)
    return Math.round(text * scale - (w - 48)) || 0;
  },
});

journey("the document's zoom in the viewer", () => {
  let page: Page;

  test("viewing, ⌘+, ⌘− and a pinch zoom the page only, with the focus in the page or in the bars; the bar shows the level, right of Full screen, from 100%; ⌘0 goes back to 100%, and at 100% leaves the key to the browser", async ({
    tab,
  }) => {
    page = tab.page;
    tab.strict = true;
    await openViewer(page, `${(await site(s)).address}/blog`);
    await expect.poll(async () => (await styled(page))?.h1).toBe("The blog");
    const look = () =>
      page.evaluate(() => {
        const b = document.getElementById("btn-zoom");
        return {
          scale: Math.round((window as any).ergaFrames.scale() * 100) / 100,
          level: b?.checkVisibility() ? b.textContent : null,
          bar: Math.round(document.querySelector(".erga-view-buttons")!.getBoundingClientRect().height),
          window: visualViewport!.scale,
        };
      });
    const start = await look();
    expect(start).toMatchObject({ scale: 1, level: "100%", window: 1 });
    // The focus in the page.
    await clickInPage(page, page.frameLocator("#frame").locator("h1"));
    await page.keyboard.press("ControlOrMeta+Equal");
    await page.keyboard.press("ControlOrMeta+Equal");
    await expect.poll(look).toEqual({ ...start, scale: 1.25, level: "125%" });
    // The focus in the bars.
    await page.locator(".erga-crumbs").click({ position: { x: 4, y: 4 } });
    await page.keyboard.press("ControlOrMeta+Minus");
    await expect.poll(look).toEqual({ ...start, scale: 1.1, level: "110%" });
    // A pinch on the trackpad over the page: ctrl with the wheel, in small steps. As it rests (the level is said),
    // nothing changes on the screen: the page is not laid out again.
    const own = () => inDoc<number[]>(page, "[innerWidth, innerHeight, scrollY]");
    const was = await own();
    expect(await stillAfter(page, [{ pinch: -10, steps: 5, at: { x: 600, y: 600 } }]), "the stillness law").toEqual({
      pixels: 0,
      places: [],
    });
    await expect.poll(async () => (await look()).scale).toBeGreaterThan(1.5);
    await expect.poll(() => page.evaluate(() => document.getElementById("zoom-said")!.textContent)).toBe("Zoom 181%");
    expect(await own(), "the page's window").toEqual(was);
    expect(await look()).toMatchObject({ bar: start.bar, window: 1 });
    await page.keyboard.press("ControlOrMeta+0");
    await expect.poll(look).toEqual(start);
    // At 100%, ⌘0 is the browser's: it puts back a tab that the browser's own menu zoomed.
    await page.evaluate(() => addEventListener("keydown", (e) => ((window as any).__kept = e.defaultPrevented), { once: true }));
    await page.keyboard.press("ControlOrMeta+0");
    await expect.poll(() => page.evaluate(() => (window as any).__kept)).toBe(false);
  });

  test("the level opens the zoom menu: 100%, Fit, the levels; Fit fills the place as the window and the agent change, until a key; on a phone the corner has the level", async () => {
    const { level, pill, menu, said, items, fitGap, scale, pick } = zoomParts(page);
    await clickOn(page, "#btn-zoom");
    await expect.poll(menu).toBe(true);
    expect(await items()).toEqual(["100% ✓", "Fit", "50%", "75%", "90%", "100% ✓", "125%", "150%", "200%"]);
    await page.keyboard.press("Escape");
    await expect.poll(menu).toBe(false);
    await pick(0.75);
    await expect.poll(level).toBe("75%");
    await expect.poll(menu).toBe(false);
    await expect.poll(said).toBe("Zoom 75%");
    // Fit: the text as wide as the place, less 24 px at each side; again as the window and the agent's panel change.
    await pick("fit");
    await expect.poll(level).toBe("Fit");
    await expect.poll(fitGap).toBe(0);
    await clickOn(page, "#btn-zoom");
    expect(await items()).toEqual(["100%", "Fit ✓", "50%", "75%", "90%", "100%", "125%", "150%", "200%"]);
    await page.keyboard.press("Escape");
    const was = page.viewportSize()!;
    const wide = await scale();
    await page.setViewportSize({ width: 900, height: was.height });
    await expect.poll(fitGap).toBe(0);
    const narrow = await scale();
    expect(narrow).toBeLessThan(wide);
    await clickOn(page, "#agent-fab");
    await expect.poll(fitGap, { message: "the agent's panel open" }).toBe(0);
    expect(await scale()).toBeLessThan(narrow);
    await clickOn(page, "#agent-close");
    await expect.poll(fitGap, { message: "the agent's panel closed" }).toBe(0);
    expect(await level()).toBe("Fit");
    // A key leaves Fit: a step from where it is, and the window's size then changes nothing.
    await page.locator(".erga-crumbs").click({ position: { x: 4, y: 4 } });
    await page.keyboard.press("ControlOrMeta+Minus");
    await expect.poll(level).toMatch(/^\d+%$/);
    const stepped = await level();
    await page.setViewportSize(was);
    await expect.poll(fitGap).toBeLessThan(-10);
    expect(await level()).toBe(stepped);
    // A phone: no room in the bar; the level shows in the corner opposite the agent FAB, and opens the same menu.
    await pick(0.75);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(pill).toBe("75%");
    expect(await level()).toBe(null);
    // Outer viewer shell stays fixed with min-height: 0 (no iOS drag slack), iframe locks text-size-adjust, and
    // #zoom-pill flips to bottom-left when body.agent-right is active so it never collides with #agent-fab.
    expect(
      await page.evaluate(() => {
        const b = getComputedStyle(document.body);
        const pillRight = document.getElementById("zoom-pill")!.getBoundingClientRect().left;
        document.body.classList.add("agent-right");
        const pillLeft = document.getElementById("zoom-pill")!.getBoundingClientRect().left;
        document.body.classList.remove("agent-right");
        return { pos: b.position, minH: b.minHeight, flipped: pillLeft < 40 && pillRight > 200 };
      })
    ).toEqual({ pos: "fixed", minH: "0px", flipped: true });
    expect(await docFrame(page)!.evaluate(() => getComputedStyle(document.documentElement).webkitTextSizeAdjust)).toBe("100%");
    // Fit on a phone: the corner says so.
    await pick("fit", "#zoom-pill");
    await expect.poll(pill).toBe("Fit");
    await expect.poll(fitGap).toBe(0);
    await pick(1, "#zoom-pill");
    await expect.poll(pill).toBe(null);
    await page.setViewportSize({ width: 1200, height: 800 });
    await expect.poll(level).toBe("100%");
  });

  test("on a touch screen, two fingers spread on the page zoom the document, not the window; at rest its page keeps its width", async () => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    const look = () =>
      page.evaluate(() => ({ scale: Math.round((window as any).ergaFrames.scale() * 100) / 100, window: visualViewport!.scale }));
    expect(await look()).toEqual({ scale: 1, window: 1 });
    const said = await page.evaluate(() => document.getElementById("zoom-said")!.textContent);
    // Two fingers on the page, spread to 1.6 times as far apart, then pinched back out past 100% without oscillation.
    await cdp.send("Input.synthesizePinchGesture", { x: 600, y: 450, scaleFactor: 1.6, relativeSpeed: 1600, gestureSourceType: "touch" });
    // (The synthetic pinch loses a part of its spread on the way.)
    await expect.poll(async () => (await look()).scale).toBeGreaterThan(1.3);
    expect((await look()).window).toBe(1);
    const width = await docFrame(page)!.evaluate<number>("innerWidth");
    await expect.poll(() => page.evaluate(() => document.getElementById("zoom-said")!.textContent)).not.toBe(said);
    expect(await docFrame(page)!.evaluate<number>("innerWidth")).toBe(width);
    await cdp.send("Input.synthesizePinchGesture", { x: 600, y: 450, scaleFactor: 0.45, relativeSpeed: 1600, gestureSourceType: "touch" });
    await expect.poll(async () => (await look()).scale).toBeLessThan(0.95);
    await page.keyboard.press("ControlOrMeta+0");
    await expect.poll(look).toEqual({ scale: 1, window: 1 });
    // When the browser itself is zoomed (visualViewport.scale > 1), reader yields touch-action: auto so pinch zooms out the browser.
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.4 });
    await expect.poll(() => docFrame(page)!.evaluate(() => getComputedStyle(document.documentElement).touchAction)).toBe("auto");
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1 });
    await expect.poll(() => docFrame(page)!.evaluate(() => getComputedStyle(document.documentElement).touchAction)).toBe("pan-x pan-y");
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await cdp.detach();
  });
});
