// The document's zoom and Export menu in the viewer, beside the reader's history (reader-history.e2e.ts, which ended the
// gate's browser step alone: the suite's time): the keys, a pinch, the level's menu with Fit, two fingers on a touch
// screen, and Export (Print / Save as PDF + offline ZIP download).
//
// V5, budget 4.5 s (tests/e2e/budget.ts). The risk it covers: The zoom's level is not in the bar at 100%, its menu has
// no Fit, or Fit does not fill the place again as the window or the agent's panel changes, or leaves the text less than
// the place's gutter at a side. A page opens at another page's level. A key, a pinch or two fingers zoom more than the page. Export in the top bar does not
// download a ZIP whose pages, styles, assets, and links open offline over file://, or its print row lacks the key with
// a mouse.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { unzipEntries } from "../../helpers/zip";
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { clickInPage, clickOn } from "../helpers/press";
import { runTool } from "../helpers/tools";
import { stillAfter } from "./frames";
import { docFrame, fast, inDoc, openViewer, site, styled } from "./viewer";

const s = await servers.main();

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
  /**
   * The room on the screen at each side of the page's text, to the window's edge or the agent's panel's, less the
   * gutter of the page's place (4% of its width, 18 to 64 px: shared/browser/zoom.ts, gutterOf): [0, 0] when Fit fits.
   */
  fitRoom: async () => {
    const text = (await inDoc<{ l: number; r: number }>(
      page,
      `(() => { const r = [...document.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, blockquote")].map((e) => e.getBoundingClientRect()).filter((q) => q.width); return { l: Math.min(...r.map((q) => q.left)), r: Math.max(...r.map((q) => q.right)) }; })()`
    ))!;
    return page.evaluate((text) => {
      const f = document.getElementById("frame")!,
        at = f.getBoundingClientRect().left,
        scale = (window as any).ergaFrames.scale() as number,
        gutter = Math.round(Math.min(64, Math.max(18, f.offsetWidth / 25))),
        panel = document.body.classList.contains("agent-open") ? document.getElementById("agent")!.getBoundingClientRect().right : 0;
      // (Not -0.)
      return [at + text.l * scale - panel - gutter, innerWidth - at - text.r * scale - gutter].map((n) => Math.round(n) || 0);
    }, text);
  },
});

journey("the document's zoom in the viewer", () => {
  let page: Page, zoomDoc: Awaited<ReturnType<typeof site>>;

  test("viewing, ⌘+, ⌘− and a pinch zoom the page only, with the focus in the page or in the bars; the bar shows the level, right of Full screen, from 100%; ⌘0 goes back to 100%, and at 100% leaves the key to the browser", async ({
    tab,
  }) => {
    page = tab.page;
    tab.strict = true;
    zoomDoc = await site(s);
    await openViewer(page, `${zoomDoc.address}/blog`);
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

  test("each page keeps its own level: another page opens at its own, or at 100%, also after a reload", async () => {
    const { level, pick } = zoomParts(page);
    const h1 = async () => (await styled(page))?.h1;
    await clickInPage(page, page.frameLocator("#frame").getByRole("link", { name: "about us" }));
    await expect.poll(h1).toBe("About us");
    await pick(1.25);
    await expect.poll(level).toBe("125%");
    await page.goBack();
    await expect.poll(h1).toBe("The blog");
    await expect.poll(level).toBe("100%");
    await page.goForward();
    await expect.poll(h1).toBe("About us");
    await expect.poll(level).toBe("125%");
    await page.reload();
    await expect.poll(h1).toBe("About us");
    await expect.poll(level).toBe("125%");
    await page.keyboard.press("ControlOrMeta+0");
    await expect.poll(level).toBe("100%");
    await page.goBack();
    await expect.poll(h1).toBe("The blog");
  });

  test("the level opens the zoom menu: 100%, Fit, the levels; Fit fills the place less its gutter at each side, at 1440, 1058 and 390 px and beside the agent, until a key; on a phone the corner has the level", async () => {
    const { level, pill, menu, said, items, fitRoom, scale, pick } = zoomParts(page);
    // (The bars' menus and the agent's panel move 8 times as fast: each check is of where they end.)
    const slow = await fast(page);
    await clickOn(page, "#btn-zoom");
    await expect.poll(menu).toBe(true);
    expect(await items()).toEqual(["100% ✓", "Fit", "50%", "75%", "90%", "100% ✓", "125%", "150%", "200%"]);
    await page.keyboard.press("Escape");
    await expect.poll(menu).toBe(false);
    await pick(0.75);
    await expect.poll(level).toBe("75%");
    await expect.poll(menu).toBe(false);
    await expect.poll(said).toBe("Zoom 75%");
    // Fit: the text as wide as the place, less the place's gutter at each side (58 px of 1440, 42 of 1058, 18 of 390);
    // again as the window and the agent's panel change.
    const was = page.viewportSize()!;
    await page.setViewportSize({ width: 1440, height: was.height });
    await pick("fit");
    await expect.poll(level).toBe("Fit");
    // (1440 px: the text, at the window's left, is at its largest, 200%, and has more room at its right.)
    await expect.poll(fitRoom).toEqual([0, 108]);
    await clickOn(page, "#btn-zoom");
    expect(await items()).toEqual(["100%", "Fit ✓", "50%", "75%", "90%", "100%", "125%", "150%", "200%"]);
    await page.keyboard.press("Escape");
    const wide = await scale();
    await page.setViewportSize({ width: 1058, height: was.height });
    await expect.poll(fitRoom).toEqual([0, 0]);
    const narrow = await scale();
    expect(narrow).toBeLessThan(wide);
    // (Beside the panel the page is smaller than 100%, in its place's middle: its text's right edge fits, and its left
    // has the page's own room too, and the 16 px from the panel to the page's place.)
    await clickOn(page, "#agent-fab");
    await expect.poll(fitRoom, { message: "the agent's panel open" }).toEqual([31, 0]);
    expect(await scale()).toBeLessThan(narrow);
    await clickOn(page, "#agent-close");
    await expect.poll(fitRoom, { message: "the agent's panel closed" }).toEqual([0, 0]);
    expect(await level()).toBe("Fit");
    // A key leaves Fit: a step from where it is, and the window's size then changes nothing. (The focus on the level, in
    // the bars: a click there would wait for the bar to rest after the panel's slide.)
    await page.focus("#btn-zoom");
    await page.keyboard.press("ControlOrMeta+Minus");
    await expect.poll(level).toMatch(/^\d+%$/);
    const stepped = await level();
    await page.setViewportSize(was);
    await expect.poll(async () => (await fitRoom()).reduce((a, b) => a + b)).toBeGreaterThan(10);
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
    await expect.poll(fitRoom).toEqual([0, 0]);
    await pick(1, "#zoom-pill");
    await expect.poll(pill).toBe(null);
    await page.setViewportSize({ width: 1200, height: 800 });
    await expect.poll(level).toBe("100%");
    await slow();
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

  test("Export in the top bar opens with keys, triggers Print, and downloads a ZIP whose pages, vendored /erga/ styles, assets, and links open offline via file://", async () => {
    const menuOpen = () => page.evaluate(() => document.getElementById("export-menu")?.checkVisibility() ?? false);
    // Open via keyboard focus/Enter, navigate with ArrowDown/ArrowUp, close with Escape (returning focus) and outside click.
    await page.locator("#btn-export").focus();
    await page.keyboard.press("Enter");
    await expect.poll(menuOpen).toBe(true);
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.export)).toBe("pdf");
    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.export)).toBe("zip");
    await page.keyboard.press("ArrowUp");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.export)).toBe("pdf");
    await page.keyboard.press("Escape");
    await expect.poll(menuOpen).toBe(false);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("btn-export");

    // Outside click in the shell and clicking into the cross-origin document frame (blur) both dismiss the menu;
    // ArrowUp after mouse-open focuses the last item.
    await clickOn(page, "#btn-export");
    await expect.poll(menuOpen).toBe(true);
    await page.keyboard.press("ArrowUp");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.export)).toBe("zip");
    await page.locator(".erga-crumbs").click({ position: { x: 4, y: 4 } });
    await expect.poll(menuOpen).toBe(false);
    await clickOn(page, "#btn-export");
    await expect.poll(menuOpen).toBe(true);
    await clickInPage(page, page.frameLocator("#frame").locator("h1"));
    await expect.poll(menuOpen).toBe(false);

    // Clicking Print or save as PDF sends `erga-print` into the document frame and closes the menu. With a mouse, its key shows.
    await inDoc(page, `(() => { window.__printed = 0; window.print = () => { window.__printed++; }; return 1; })()`);
    await clickOn(page, "#btn-export");
    expect(await page.locator('#export-menu [data-export="pdf"]').innerText()).toMatch(/^Print or save as PDF\n(⌘P|Ctrl\+P)\n/);
    await clickOn(page, '#export-menu [data-export="pdf"]');
    await expect.poll(menuOpen).toBe(false);
    await expect.poll(() => inDoc<number>(page, "window.__printed")).toBe(1);

    // Add a page using shared `/erga/erga.css` so the downloaded ZIP proves real `/erga/` vendoring offline.
    const added = await runTool(s.root, "write", {
      document: zoomDoc.id,
      files: {
        "styled.html": `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Styled</title><link rel="stylesheet" href="/erga/erga.css"></head><body><main class="erga-prose"><h1>Styled notes</h1><p>Uses shared Erga typography.</p></main></body></html>`,
      },
    });
    expect(added.ok).toBe(true);

    await clickOn(page, "#btn-export");
    const [dl] = await Promise.all([page.waitForEvent("download"), clickOn(page, '#export-menu [data-export="zip"]')]);
    expect(dl.suggestedFilename()).toMatch(/\.zip$/);
    const zipPath = await dl.path();
    expect(zipPath).toBeTruthy();
    const entries = unzipEntries(new Uint8Array(readFileSync(zipPath!)));
    const root = [...entries.keys()][0]!.split("/")[0]!;
    expect(entries.has(`${root}/erga/erga.css`)).toBe(true);
    const outDir = mkdtempSync(join(tmpdir(), "erga-offline-zip-"));
    const offline = await page.context().newPage();
    const errors: string[] = [];
    offline.on("pageerror", (e) => errors.push(e.message));
    offline.on("console", (m) => {
      if (m.type() == "error") errors.push(m.text());
    });
    try {
      for (const [name, bytes] of entries) {
        const dest = join(outDir, name);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, bytes);
      }
      await offline.goto(pathToFileURL(join(outDir, root, "blog/index.html")).href);
      await expect
        .poll(() =>
          offline.evaluate(() => {
            const h = document.querySelector("h1");
            return h ? { h1: h.textContent, color: getComputedStyle(h).color } : null;
          })
        )
        .toEqual({ h1: "The blog", color: "rgb(180, 40, 30)" });
      // Same-doc canonical link rewritten to relative .html works over file://.
      await offline.getByRole("link", { name: "About", exact: true }).click();
      await expect.poll(() => offline.locator("h1").textContent()).toBe("About us");
      // Relative subpage link + "./" rewritten to index.html work over file://.
      await offline.getByRole("link", { name: "A post", exact: true }).click();
      await expect.poll(() => offline.locator("h1").textContent()).toBe("Spring migration");
      await offline.getByRole("link", { name: "Blog", exact: true }).click();
      await expect.poll(() => offline.locator("h1").textContent()).toBe("The blog");
      // Nested page with a real bundled image loads it cleanly offline.
      await offline.goto(pathToFileURL(join(outDir, root, "blog/drafts/owls.html")).href);
      await expect
        .poll(() =>
          offline.evaluate(() => {
            const img = document.getElementById("owl") as HTMLImageElement | null;
            return { h1: document.querySelector("h1")?.textContent, ok: !!img && img.complete && img.naturalWidth > 0 };
          })
        )
        .toEqual({ h1: "Owls at night", ok: true });
      // Page referencing `/erga/erga.css` loads its vendored stylesheet and typography offline.
      await offline.goto(pathToFileURL(join(outDir, root, "styled.html")).href);
      await expect
        .poll(() =>
          offline.evaluate(() => ({
            h1: document.querySelector("h1")?.textContent,
            sheets: document.styleSheets.length,
            literata: getComputedStyle(document.querySelector("main")!).fontFamily.includes("Literata"),
          }))
        )
        .toEqual({ h1: "Styled notes", sheets: 1, literata: true });
      expect(errors).toEqual([]);
    } finally {
      await offline.close();
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
