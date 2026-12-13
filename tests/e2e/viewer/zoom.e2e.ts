// The document's zoom in the viewer, beside the reader's history (reader-history.e2e.ts, which ended the gate's browser
// step alone: the suite's time): the keys, a pinch, the level's menu with Fit, and two fingers on a touch screen.
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { clickInPage, clickOn } from "../helpers/press";
import { stillAfter } from "./frames";
import { docFrame, inDoc, openViewer, site, styled } from "./viewer";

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
