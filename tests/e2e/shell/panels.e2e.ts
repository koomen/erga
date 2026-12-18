// The editor's panels and bars over one page: the Share card and Connect an agent, the zoom of the page (the bars
// keep their size), the agent pane's colours on a dark page, a reload at a phone's width, and the bars on a phone. And
// a canvas, which has the whole window under them.
//
// S2, budget 13 s (tests/e2e/budget.ts). The risk it covers: A panel or a bar covers the text, or a control is out of
// reach on a phone or at a zoom. A pinch moves the page from under the pointer; a zoomed page has an edge out of reach;
// the browser's own zoom of the window has no way back. A phone opens a page at a zoom kept before. A page with no
// editor of its own does not get the text editor, or gets it twice when it names it itself; Erga's inline scripts in a
// page are more than one.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { SETTLED_ZOOM } from "../editor/caret-helpers";
import { DISK_MS, editor, F, openEditor, type Editor } from "../helpers/editor";
import { agentClosed, expect, journey, servers, test } from "../helpers/fixtures";
import { pointerOnPage, pressOn } from "../helpers/press";
import { ergaScripts } from "../templates/templates";
import { agentPrompt } from "../../../client/common/agent-prompt";
import { atRest, soon } from "./shell";
import { stillAfter, type Input } from "../viewer/frames";
import { inWay } from "../viewer/viewer";

const s = await servers.main();

/** The page's frame in the window: its left and top. */
const FRAME = `(() => { const r = document.getElementById("frame").getBoundingClientRect(); return [r.left, r.top]; })()`;
/** Where the room beside the agent's pane ends: the left edge of what the pane leaves clear (--frame-l). */
const PANE = `parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--frame-l"))`;

journey("the panels and the bars over a page", () => {
  let ed: Editor, page: Page;
  /** The page's size before any zoom, and the sizes of Erga's own parts with the agent's pane open. */
  let before: { scale: number; width: number; height: number }, shell: Awaited<ReturnType<typeof chrome>>;

  /**
   * A click as a person makes it: the mouse goes to the element (which brings back the controls that typing hid; they
   * move in as they come), then clicks at its middle, once nothing covers it there.
   */
  const clickOn = async (selector: string) => {
    const centre = () =>
      page.evaluate((sel) => {
        const r = document.querySelector(sel)!.getBoundingClientRect(),
          x = r.x + r.width / 2,
          y = r.y + r.height / 2;
        return document.querySelector(sel)!.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
      }, selector);
    const box = (await page.locator(selector).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
    await soon(centre).toBeTruthy();
    await pressOn(page, selector);
  };
  const cardOpen = () => ed.eval<boolean>(`!document.getElementById("sharing").hidden`);
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  /** The page's scripts from Erga's origin: the library's address, and its build. */
  const library = () =>
    ed.frame<string[]>(
      `[...${F}.querySelectorAll("script[src]")].map((x) => new URL(x.src)).filter((u) => u.pathname.startsWith("/erga/")).map((u) => (u.origin == ${F}.location.origin ? "own origin" : u.origin) + u.pathname)`
    );
  /** The page's scale, and the h1's box as the tab draws it. */
  const zoomed = () =>
    ed.frame<{ scale: number; width: number; height: number }>(`(() => {
      const scale = ${SETTLED_ZOOM}, h = ${F}.querySelector("h1").getBoundingClientRect();
      return { scale, width: h.width * scale, height: h.height * scale };
    })()`);
  const scale = async () => (await zoomed()).scale;
  /** The sizes of Erga's own parts. */
  const chrome = () =>
    ed.eval<{ header: number; font: number; agent: number; agentFont: number; dpr: number }>(`(() => {
      const h = document.querySelector(".chrome-top"), a = document.getElementById("agent");
      return { header: h.getBoundingClientRect().height, font: parseFloat(getComputedStyle(h).fontSize), agent: a.getBoundingClientRect().width,
        agentFont: parseFloat(getComputedStyle(document.getElementById("agent-input")).fontSize), dpr: devicePixelRatio };
    })()`);
  /** A point in the tab, `at` along an element's width, on the page as it is drawn (scaled). */
  const pointOn = async (selector: string, at = 0.5) => {
    const f = await ed.frameAt();
    const r = await ed.frame<{ x: number; y: number }>(`(() => {
      const k = window.ergaFrame?.zoom ?? 1, r = ${F}.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: (r.left + r.width * ${at}) * k, y: (r.top + r.height / 2) * k };
    })()`);
    return { x: f.x + r.x, y: f.y + r.y };
  };
  /** A click just after the end of an element's text, on the page as it is drawn (scaled, and moved sideways). */
  const clickEndZoomed = async (selector: string) => {
    const f = await ed.frameAt();
    const r = await ed.frame<{ x: number; y: number }>(`(() => {
      const k = window.ergaFrame?.zoom ?? 1, range = ${F}.createRange();
      range.selectNodeContents(${F}.querySelector(${JSON.stringify(selector)}));
      const r = [...range.getClientRects()].at(-1);
      return { x: r.right * k + 2, y: (r.top + r.height / 2) * k };
    })()`);
    await ed.click(f.x + r.x, f.y + r.y);
  };
  /** The zoom action's text in the bar, or null where it is not in sight. */
  const zoomAction = () =>
    page.evaluate(() => {
      const b = document.getElementById("btn-zoom");
      return b?.checkVisibility() ? b.textContent!.trim() : null;
    });
  /** The two bars as they show on a phone: the buttons in sight, the account menu, the breadcrumbs' bar against the buttons'. */
  const look = () =>
    ed.eval<{
      shown: string[];
      menu: boolean;
      navRight: number;
      topLeft: number;
      titleWidth: number;
      titleIn: boolean;
    }>(`(() => {
      const top = document.querySelector(".chrome-top").getBoundingClientRect(), nav = document.getElementById("nav-documents").getBoundingClientRect();
      const title = document.getElementById("doc-title").getBoundingClientRect();
      const shown = [...document.querySelectorAll(".chrome-top :is(.icon-btn, .avatar)")].filter((b) => {
        const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        return r.width > 0 && b.contains(document.elementFromPoint(x, y));
      }).map((b) => b.id || (b.classList.contains("me") ? "me" : b.className));
      return {
        shown,
        menu: !document.getElementById("account").hidden,
        navRight: nav.right, topLeft: top.left,
        titleWidth: Math.round(title.width),
        titleIn: title.right <= nav.right + 0.5 && title.left >= nav.left - 0.5,
      };
    })()`);

  test("Connect an agent opens its dialog; its MCP row copies one line, Erga's MCP server and then this document, and opens no card", async ({
    tab,
  }) => {
    ed = await openEditor(tab, s, "page");
    page = tab.page;
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(ed.address).origin });
    expect(await library(), "Erga adds room sync by its one address, on the page's own origin").toEqual(["own origin/erga/room.js"]);
    // The page has no editor of its own: it takes Erga's text editor, whose build room sync imports, one time. Erga's
    // inline scripts in it are one.
    expect(await ergaScripts(page)).toEqual({ room: true, text: true, inline: 1 });
    // A document's page calls only its own origin: its scripts, its start, its fonts (the gate checks one cookie there).
    expect(
      await ed.frame<string[]>(
        `[...new Set(${F}.defaultView.performance.getEntriesByType("resource").map((e) => new URL(e.name).origin))].filter((o) => o != ${F}.location.origin)`
      ),
      "the origins the page's requests went to, besides its own"
    ).toEqual([]);
    await ed.clickEnd("h1");
    await ed.idle();
    expect(await ed.eval<string>(`document.getElementById("btn-agent-share").dataset.tip`)).toBe("Connect an agent");
    await clickOn("#btn-agent-share");
    const mcp = page.locator('erga-connect dialog[open] [data-way="mcp"]');
    await pressOn(page, inWay("mcp", ".head"));
    await pressOn(page, inWay("mcp", ".copy"));
    await soon(() => mcp.locator(".copy").textContent()).toBe("Copied ✓");
    expect(await clipboard()).toBe(agentPrompt(new URL(ed.address).pathname, new URL(ed.address).origin));
    // Escape closes the dialog, and nothing else: the Share card stays closed, and the bars stay.
    await page.keyboard.press("Escape");
    expect(
      await ed.eval<boolean>(
        `!document.querySelector("erga-connect").shadowRoot.querySelector("dialog").open && document.getElementById("sharing").hidden && !document.body.classList.contains("chrome-hidden")`
      )
    ).toBe(true);
  });

  test("the Share card offers Can comment: the owner adds a commenter with it, and their line shows it; the link offers it too", async () => {
    await clickOn("#btn-share");
    await soon(() => ed.eval<number>(`document.querySelectorAll("#sharing-list li").length`)).toBe(1);
    const labels = (sel: string) =>
      ed.eval<string[]>(`[...document.querySelector(${JSON.stringify(sel)}).options].map((o) => o.textContent)`);
    expect(await labels("#sharing-add select[name=role]")).toEqual(["Can edit", "Can comment", "Can view"]);
    expect(await labels("#sharing-org")).toEqual(["No access", "Can view", "Can comment", "Can edit"]);
    expect(await labels("#sharing-links select")).toEqual(["No access", "Can view", "Can comment", "Can edit"]);
    await clickOn("#sharing-add input[name=who]");
    await page.keyboard.type("Ada");
    await page.locator("#sharing-add select[name=role]").selectOption({ label: "Can comment" });
    await page.locator("#sharing-add input[name=who]").press("Enter");
    await soon(() =>
      ed.eval<string | null>(
        `document.querySelector("#sharing-list select[aria-label='Role for ada']")?.selectedOptions[0].textContent ?? null`
      )
    ).toBe("Can comment");
  });

  test('Copy doc link says "Copied ✓" on its button, puts the link on the clipboard, then the card closes and the caret is back on the page', async () => {
    await clickOn("#sharing-copy");
    await soon(() => ed.eval<string>(`document.querySelector("#sharing-copy").textContent`)).toBe("Copied ✓");
    expect(await clipboard()).toBe(ed.address);
    await soon(cardOpen).toBe(false);
    await ed.idle();
    await ed.type("x");
    await soon(() => ed.textOf("h1")).toBe("Launch notesx");
    expect(await ed.caretIn("h1")).toBe(true);
    // Open again: the button has its own name back.
    await clickOn("#btn-share");
    await soon(cardOpen).toBe(true);
    expect(await ed.eval<string>(`document.querySelector("#sharing-copy").textContent`)).toBe("Copy doc link");
    await ed.press("Escape");
    await soon(cardOpen).toBe(false);
  });

  test("zoomed, the bar shows the level; ⌘0, or 100% in the menu it opens, goes back to 100%; a zoom never reloads the page", async () => {
    before = await zoomed();
    expect(before.scale).toBe(1);
    // A mark in the page's window: a reload of the frame loses it.
    await ed.frame("(window.__kept = true)");
    await soon(zoomAction).toBe("100%");
    // Two steps out, with the caret in the page: the bar shows 80%.
    await ed.clickEnd("h1");
    await ed.press("ControlOrMeta+Minus");
    await ed.press("ControlOrMeta+Minus");
    await soon(scale).toBeCloseTo(0.8, 2);
    await soon(zoomAction).toBe("80%");
    // ⌘0 (Ctrl+0 on Windows and Linux), in the page: back to 100%, and the action goes away.
    await ed.press("ControlOrMeta+Digit0");
    await soon(scale).toBe(1);
    await soon(zoomAction).toBe("100%");
    // A step in, and 100% in the action's menu.
    await ed.press("ControlOrMeta+Equal");
    await soon(zoomAction).toBe("110%");
    await pressOn(page, "#btn-zoom");
    await pressOn(page, '#zoom-menu [data-level="1"]');
    await soon(scale).toBe(1);
    await soon(zoomAction).toBe("100%");
    expect(await ed.frame("window.__kept === true"), "the page did not load again").toBe(true);
  });

  test("⌘+, ⌘− and ctrl with the wheel zoom the page only; a click on the zoomed page types there; ⌘0 resets", async () => {
    await ed.openAgent();
    // (The pane has opened: the page has moved aside, and rests.)
    let left = -1;
    await soon(async () => {
      const was = left;
      left = (await ed.frameAt()).x;
      await ed.settle();
      return was == left;
    }).toBe(true);
    shell = await chrome();
    expect(shell.agent).toBeGreaterThan(100);
    const start = await zoomed();

    // The keys, from the agent's box (the shell) and from the page (the frame forwards them).
    await ed.press("ControlOrMeta+Equal");
    await soon(scale).toBeCloseTo(1.1, 2);
    await clickEndZoomed("h1");
    await ed.press("ControlOrMeta+Equal");
    await soon(scale).toBeCloseTo(1.25, 2);
    expect((await ed.toast()).text).toBe("Zoom 125%");
    expect((await zoomed()).height).toBeGreaterThan(start.height * 1.2);
    expect(await chrome()).toEqual(shell);

    // A click on the zoomed page lands where it's aimed: at the end of the h1, typing goes there.
    await clickEndZoomed("h1");
    await ed.type("!");
    await soon(() => ed.textOf("h1")).toBe("Launch notesx!");

    // Ctrl with the wheel, over the page (its heading below the bars) and over the controls: a step out each time.
    const p = await pointOn("h2");
    await pointerOnPage(page, p.x, p.y);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, 100);
    await soon(scale).toBeCloseTo(1.1, 2);
    const head = await ed.eval<{ x: number; y: number }>(
      `(() => { const r = document.querySelector(".chrome-top").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`
    );
    await page.mouse.move(head.x, head.y);
    await page.mouse.wheel(0, 100);
    await page.keyboard.up("Control");
    await soon(scale).toBeCloseTo(1, 2);
    await ed.press("ControlOrMeta+Minus");
    await soon(scale).toBeCloseTo(0.9, 2);
    expect(await chrome()).toEqual(shell);

    // ⌘0: back to 100%, and the page as large as it was.
    await ed.press("ControlOrMeta+Digit0");
    await soon(scale).toBe(1);
    expect((await zoomed()).height).toBeCloseTo(start.height, 0);
  });

  test("editing, a pinch zooms around the pointer and the page keeps its width and its height, the point still under the pointer as it rests; the wheel moves it down to its bottom, and across until its text's edge is the gutter inside the window; the keys reach 50% and 200%, under the bars", async () => {
    /** The page as drawn against its place (the window beside the agent's pane): 0 where it ends at the place's edge. */
    const edges = () =>
      ed.eval<{ left: number; right: number }>(`(() => {
        const f = document.getElementById("frame"), r = f.getBoundingClientRect(), css = getComputedStyle(document.documentElement);
        const l = parseFloat(css.getPropertyValue("--frame-l")) || 0, rr = parseFloat(css.getPropertyValue("--frame-r")) || 0;
        return { left: Math.round(r.left - l) + 0, right: Math.round(r.right - (innerWidth - rr)) + 0 };
      })()`);
    /** The width of the page's place on the screen. */
    const place = () =>
      ed.eval<number>(
        `innerWidth - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--frame-l")) || 0) - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--frame-r")) || 0)`
      );
    /** The page's own window: its width, in its px. */
    const inner = () => ed.frame<number>("innerWidth");
    /** The page's window, as drawn: as tall as its place (under the bars), at any level. */
    const tall = () => ed.eval<number>(`Math.round(document.getElementById("frame").getBoundingClientRect().height)`);
    const height = await tall();
    /** The bars are in sight, at their own size, and the window itself is not zoomed. */
    const bars = async () => ({
      ...(await chrome()),
      top: await ed.eval<boolean>(`(() => {
      const h = document.querySelector(".chrome-top"), r = h.getBoundingClientRect();
      return visualViewport.scale == 1 && r.top >= 0 && r.right <= innerWidth && h.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    })()`),
    });
    const width = await place();
    /** The page's window: as tall as its place at 100%, at every level above it. */
    const innerTall = await ed.frame<number>("innerHeight");
    // At 150%, where this short page has room to scroll: the page keeps its width (the readers' layout) and its
    // height, magnified around its text's middle.
    for (let i = 0; i < 3; i++) await ed.press("ControlOrMeta+Equal");
    await soon(scale).toBe(1.5);
    expect(await inner()).toBe(width);
    expect(await ed.frame<number>("innerHeight")).toBe(innerTall);
    const at150 = await edges();
    expect(Math.abs(at150.left + width / 4), "the text's middle stays where it is").toBeLessThan(width / 20);
    expect(at150.right - at150.left).toBe(width / 2);
    // From here on, each time the page's window gets another size: its height.
    await ed.frame(`(() => {
      const seen = (window.__laid = []);
      new ResizeObserver(() => seen.push(innerHeight)).observe(document.querySelector("erga-view") ?? document.documentElement);
      return true;
    })()`);
    // A trackpad's pinch on the lede's top edge: ctrl with the wheel, in many small moves. That point stays under the
    // pointer as it goes, and the page keeps its layout until the pinch rests.
    const lede = async () =>
      (await ed.frameAt()).y +
      (await ed.frame<number>(`document.querySelector("p.lede").getBoundingClientRect().top * (window.ergaFrame?.zoom ?? 1)`));
    const p = await pointOn("p.lede", 0.25),
      y = await lede();
    await pointerOnPage(page, p.x, y);
    await page.keyboard.down("Control");
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -3.5);
    // (The level as the page is drawn now, during the pinch.)
    await soon(() => ed.frame<number>("window.ergaFrame?.zoom ?? 1")).toBeCloseTo(1.5 * Math.exp(0.21), 2);
    expect(Math.abs((await lede()) - y), "the lede, during the pinch").toBeLessThan(3);
    // It rests: the lede where it was on the screen; the page's window keeps its size.
    await soon(() => ed.eval<string>(`document.getElementById("zoom-said").textContent`)).toBe("Zoom 185%");
    expect(Math.abs((await lede()) - y)).toBeLessThan(3);
    expect(await inner()).toBe(width);
    // (The observer says the first height only.)
    expect(await ed.frame<number>(`new Set(window.__laid).size`), "the page's heights: the one before the pinch").toBe(1);
    // And on, to the least: the pinch stops at 50%.
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, 49.5);
    await page.keyboard.up("Control");
    await soon(zoomAction).toBe("50%");
    await soon(tall).toBe(height);
    expect(await inner()).toBe(width);
    expect(await bars()).toEqual({ ...shell, top: true });

    // At the most, 200%: the wheel takes the page down to its bottom, and across to its right edge.
    await ed.press("ControlOrMeta+Digit0");
    for (let i = 0; i < 6; i++) await ed.press("ControlOrMeta+Equal");
    await soon(zoomAction).toBe("200%");
    await pointerOnPage(page, p.x, y);
    await page.mouse.wheel(0, 20000);
    await soon(() => ed.frame<boolean>(`scrollY > 0 && scrollY + innerHeight >= document.documentElement.scrollHeight - 1`)).toBe(true);
    await page.mouse.wheel(4000, 0);
    /** The text's right edge, as drawn, against the place's right edge. */
    const textRight = async () =>
      (await ed.frameAt()).x +
      (await ed.frame<number>(
        `Math.max(...[...${F}.body.querySelectorAll("p, li, h1, h2, h3")].map((e) => e.getBoundingClientRect().right)) * (window.ergaFrame?.zoom ?? 1)`
      )) -
      (await ed.eval<number>(`innerWidth - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--frame-r")) || 0)`));
    // (The gutter of the page's place, the 688 px beside the agent's pane: 4% of it.)
    await soon(async () => Math.round(await textRight())).toBe(-28);

    // The keys, down to the least and back to 100%: the bars stay where they are, at their size.
    for (let i = 0; i < 10; i++) await ed.press("ControlOrMeta+Minus");
    await soon(zoomAction).toBe("50%");
    expect(await bars()).toEqual({ ...shell, top: true });
    await ed.press("ControlOrMeta+Digit0");
    await soon(scale).toBe(1);
    await soon(zoomAction).toBe("100%");
    expect(await edges()).toEqual({ left: 0, right: 0 });
  });

  test("a column page is only magnified: a pinch rests with nothing on the screen changing; at 50% the page reaches the window's bottom; at 200% the wheel brings its last line into sight", async () => {
    /** The page's window: its size, and where it is scrolled to. */
    const own = () => ed.frame<number[]>("[innerWidth, innerHeight, scrollY]");
    // (Scrolled part of the way down, once the last test's zoom back to 100% has taken the page back to its end.)
    await soon(async () => (await own())[2]).toBe(await ed.frame<number>("document.documentElement.scrollHeight - innerHeight"));
    await ed.frame("(scrollTo(0, 102), 0)");
    const was = await own();
    /** Where the lede is drawn, down the tab. */
    const lede = async () =>
      Math.round((await ed.frameAt()).y + (await ed.frame<number>(`${F}.querySelector("p.lede").getBoundingClientRect().top`)));
    const ledeWas = await lede();
    // A trackpad's pinches on the lede: each time the input stops, nothing changes on the screen (the stillness law:
    // tests/e2e/viewer/frames.ts).
    const p = await pointOn("p.lede", 0.25);
    await pointerOnPage(page, p.x, p.y);
    // 100% sticks: a pinch of 3.5% stays at exactly 100%; pinches through it, down and back up, go on smoothly.
    for (const [history, side] of [
      [[{ pinch: -3.5, steps: 1, at: p }], 0],
      [[{ pinch: 3.5, at: p }], -1],
      [[{ pinch: -3.5, steps: 9, at: p }], 1],
    ] satisfies [Input[], number][]) {
      expect(await stillAfter(page, history), JSON.stringify(history)).toEqual({ pixels: 0, places: [] });
      expect(Math.sign((await scale()) - 1), JSON.stringify(history)).toBe(side);
      // Above 100%, never laid out again: the page's window is as it was, also after a pinch below 100% (where it is
      // taller: see 50%, below), so the text is where it was.
      if (side >= 0) expect(await own(), "the page's window").toEqual(was);
    }
    await soon(() => ed.eval<string>(`document.getElementById("zoom-said").textContent`)).toMatch(/^Zoom \d+%$/);
    await ed.press("ControlOrMeta+Digit0");
    await soon(lede).toBe(ledeWas);
    // At 50%, the page's picture goes down to the window's bottom: nothing below it is cut off.
    for (let i = 0; i < 5; i++) await ed.press("ControlOrMeta+Minus");
    await soon(zoomAction).toBe("50%");
    await soon(() =>
      ed.eval<number>(`Math.round(innerHeight - document.getElementById("frame").getBoundingClientRect().bottom)`)
    ).toBeLessThanOrEqual(0);
    // At 200%, the wheel down to the end: the page's last line is in sight, under the bars.
    await ed.press("ControlOrMeta+Digit0");
    for (let i = 0; i < 6; i++) await ed.press("ControlOrMeta+Equal");
    await soon(zoomAction).toBe("200%");
    await pointerOnPage(page, p.x, p.y);
    for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 5000);
    const last = async () => {
      const f = await ed.frameAt();
      const r = await ed.frame<{ top: number; bottom: number }>(`(() => {
        const k = window.ergaFrame?.zoom ?? 1, r = [...${F}.body.querySelectorAll("p, li, h1, h2, h3")].at(-1).getBoundingClientRect();
        return { top: r.top * k, bottom: r.bottom * k };
      })()`);
      return { top: f.y + r.top, bottom: f.y + r.bottom };
    };
    const height = await ed.eval<number>("innerHeight");
    await soon(async () => {
      const l = await last();
      return l.top >= 56 && l.bottom <= height;
    }).toBe(true);
    await ed.press("ControlOrMeta+Digit0");
    await soon(scale).toBe(1);
  });

  test("a window the browser zoomed itself keeps its pinch in the editor: a pinch out brings the bars back, and the next one zooms the page", async () => {
    // The browser's own pinch (a reader's, or one before the editor was up): the window is 2 times larger, and the bars out of sight.
    const cdp = await page.context().newCDPSession(page);
    const windowZoom = () => page.evaluate(() => Math.round(visualViewport!.scale * 100) / 100);
    const pinch = (by: number) =>
      cdp.send("Input.synthesizePinchGesture", { x: 300, y: 250, scaleFactor: by, relativeSpeed: 2000, gestureSourceType: "mouse" });
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
    await soon(windowZoom).toBe(2);
    // A pinch out, on the page: the window's, all the way, and not the page's too.
    await pinch(0.25);
    await soon(windowZoom).toBe(1);
    expect(await scale()).toBe(1);
    // The next one is the page's.
    await pinch(0.8);
    await soon(scale).toBeCloseTo(0.8, 1);
    expect(await windowZoom()).toBe(1);
    await ed.press("ControlOrMeta+Digit0");
    await soon(scale).toBe(1);
    await cdp.detach();
  });

  test("the agent pane is glass of the page's colour, with dark text on a white page and light text on a dark one, and Erga's style bar is dark on it", async () => {
    const look = () =>
      page.evaluate(() => {
        const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
        return {
          glass: style(".agent-glass").backgroundColor,
          white: document.documentElement.classList.contains("page-white"),
          chat: style("#agent-log").color,
          crumb: style(".nav-title").color,
          toolbar: style(".erga-bar-r").backgroundImage,
          input: style("#agent-input").backgroundColor,
        };
      });
    const light = await look();
    expect(light.chat).toBe("rgb(28, 28, 31)");
    // The board's mix comes through as color(srgb …). A stylesheet edit alone must update the glass and the page's style bar.
    const css = join(ed.dir, "style.css");
    writeFileSync(
      css,
      readFileSync(css, "utf8") +
        `
      body { background: color-mix(in srgb, #e4e8ee 6%, #18181b); color: #e8e8f0; }
      body[data-theme="auto"] { background: color(srgb 1 1 1); }
      @media (prefers-color-scheme: dark) { body[data-theme="auto"] { background: rgb(36, 36, 40); } }
    `
    );
    await soon(() => ed.frame<string>(`getComputedStyle(${F}.body).backgroundColor`), DISK_MS).toContain("color(srgb");
    const ink = "rgb(202, 202, 210)";
    await soon(look).toMatchObject({ chat: ink, crumb: ink, input: "rgba(255, 255, 255, 0.06)" });
    const mixed = await look();
    expect(mixed.glass).not.toBe(light.glass);
    expect(mixed.toolbar).toContain("rgba(255, 255, 255, 0.1)");
    const styleBar = () => ed.controls<boolean>(`!!C.querySelector(".dark")`);
    await soon(styleBar).toBe(true);
    // The page switches its own theme without a resize. White in sRGB has channels of 1, not 1/255.
    await ed.frame(`${F}.body.dataset.theme = "auto"`);
    await soon(look).toMatchObject({ white: true, chat: light.chat, crumb: light.crumb, input: light.input });
    await soon(styleBar).toBe(false);
    await page.emulateMedia({ colorScheme: "dark" });
    await soon(styleBar).toBe(true);
    await soon(look).toMatchObject({ chat: ink, crumb: ink, input: mixed.input });
    await page.emulateMedia({ colorScheme: "light" });
    // The pane's text size: its level in the pane's head, in the look of the page's zoom, opens the levels; 125% makes
    // the conversation and the message box larger, and not the pane. (A reload keeps it: the next step.)
    const pane = () =>
      ed.eval<{ level: string; text: number; width: number }>(
        `({ level: document.getElementById("agent-zoom").textContent, text: parseFloat(getComputedStyle(document.getElementById("agent-input")).fontSize), width: Math.round(document.getElementById("agent").getBoundingClientRect().width) })`
      );
    const was = await pane();
    expect(was.level).toBe("100%");
    await clickOn("#agent-zoom");
    await clickOn('#agent-zoom-menu [data-level="1.25"]');
    await soon(pane).toEqual({ level: "125%", text: was.text * 1.25, width: was.width });
    // Its menu as a menu: the arrows move in it, and Escape closes it, not the pane.
    await clickOn("#agent-zoom");
    await page.keyboard.press("ArrowDown");
    expect(await ed.eval<string>(`document.activeElement.dataset.level`)).toBe("1.5");
    await page.keyboard.press("Escape");
    expect(
      await ed.eval<boolean[]>(`[document.getElementById("agent-zoom-menu").hidden, document.body.classList.contains("agent-open")]`)
    ).toEqual([true, true]);
  });

  test("a reload at a phone's width keeps the zoom, and on a phone opens the page at 100% and keeps none; the agent starts closed; a page that names erga/text itself gets it once", async () => {
    await ed.press("ControlOrMeta+Equal");
    await soon(scale).toBeCloseTo(1.1, 2);
    // The page names the text editor itself: its address only asks for it, and room sync imports the build, one time.
    ed.write(ed.disk().replace("</head>", `<script type="module" src="/erga/text.js"></script>\n</head>`));
    await soon(() => ed.source(), DISK_MS).toContain("/erga/text.js");
    expect(await ed.eval<boolean>(`document.body.classList.contains("agent-open")`), "on a desktop the agent is open").toBe(true);
    // (A page of text stays beside the agent's pane, where nothing covers it: only a canvas goes under it, below.)
    // (Its place: zoomed, the frame is drawn wider than its place, and shows only there.)
    expect(
      await ed.eval<number[]>(`(() => { const f = document.getElementById("frame"); return [f.offsetLeft, f.offsetTop]; })()`),
      "a text page's frame starts at the pane's side"
    ).toEqual([await ed.eval<number>(PANE), 0]);
    // Zoomed and down the page, a reload puts it back where it was (the re-render oracle's hunt, 2026-12-11: the bars'
    // room at the zoom came after the place, and moved the page 5 px).
    // (The page keeps its place on the next frame: a person's reload comes later than that.)
    const y = await ed.frame<number>(
      `(scrollTo(0, 200), new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(scrollY)))))`
    );
    expect(y, "the page goes down").toBeGreaterThan(100);
    await soon(() =>
      ed.frame<boolean>(
        `Object.keys(sessionStorage).some((k) => k.startsWith("erga:view:") && JSON.parse(sessionStorage.getItem(k)).y == ${y})`
      )
    ).toBe(true);
    await page.reload();
    await soon(() => ed.eval<string>(`document.getElementById("agent-zoom").textContent`)).toBe("125%");
    // (Back to 100%: the composer's height on a phone, below, is at 100%.)
    await clickOn("#agent-zoom");
    await clickOn('#agent-zoom-menu [data-level="1"]');
    await soon(() => ed.eval<string>(`document.getElementById("agent-zoom").textContent`)).toBe("100%");
    await ed.loaded();
    // (Once the page shows, at its place, and knows its zoom.)
    await soon(() =>
      ed.frame<boolean>(`getComputedStyle(document.documentElement).visibility == "visible" && window.__ergaReader?.zoomed?.zoom > 1`)
    ).toBe(true);
    expect(
      await ed.frame<number>(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(scrollY))))`),
      "zoomed, a reload keeps the place"
    ).toBe(y);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await ed.loaded();
    expect(await ed.eval<boolean>(`document.body.classList.contains("agent-open")`), "on a phone the agent starts closed").toBe(false);
    // (A narrow window on a desk keeps the zoom: only a phone, whose pointer is a finger, keeps none.)
    await soon(scale).toBeCloseTo(1.1, 2);
    // Was a bug (Pete's, 2026-12-10): in a window this narrow, the agent opened, and a moment later the tab loaded again
    // for a new release (client/live/live.ts, at the next quiet moment, with location.reload()): the agent was closed
    // again, as on a page opened afresh. Now a tab loaded again comes back as it was, the agent open.
    await clickOn("#agent-fab");
    // A phone keeps no zoom (Pete's phone, 2026-12-13: one pinch's 62% came back at each load, small text between
    // wide margins): loaded there, the page is at 100% from its first frame (viewer-layout-early.ts: whether the
    // window ever has the zoom's class as it loads), and the level kept before is gone.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    // (Trap: without Page.enable, Chromium takes the script and never runs it.)
    await cdp.send("Page.enable");
    const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `if (top == window) new MutationObserver(() => (window.__zoomed ||= document.documentElement?.classList.contains("erga-zoomed"))).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] })`,
    });
    await page.reload();
    await ed.loaded();
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    expect(await ed.eval("!!window.__zoomed"), "loaded on a phone, the page was drawn at the zoom kept before").toBe(false);
    expect(await ed.eval<boolean>(`document.body.classList.contains("agent-open")`), "loaded again, the agent stays open").toBe(true);
    // The pane's text at 80% under a finger: the message box stays at 16px (iOS Safari zooms the page for a smaller
    // field that takes the focus), and the conversation shrinks.
    await clickOn("#agent-zoom");
    await clickOn('#agent-zoom-menu [data-level="0.8"]');
    expect(
      await ed.eval<[boolean, string, number]>(
        `[matchMedia("(pointer: coarse)").matches, document.getElementById("agent-zoom").textContent, parseFloat(getComputedStyle(document.getElementById("agent-input")).fontSize)]`
      )
    ).toEqual([true, "80%", 16]);
    await clickOn("#agent-zoom");
    await clickOn('#agent-zoom-menu [data-level="1"]');
    await clickOn("#agent-close");
    const kept = `localStorage.getItem("erga:zoom:v2:" + document.querySelector('meta[name="erga-doc"]').content + ":" + (document.querySelector('meta[name="erga-page"]')?.content || "index.html"))`;
    await soon(async () => [await scale(), await ed.eval(kept)]).toEqual([1, null]);
    // Zoomed out on a phone in Edit mode, the page keeps its 100% line breaks, smaller, in the middle (a column page:
    // shared/browser/zoom.ts); and that level is not kept.
    await ed.press("ControlOrMeta+Minus");
    await soon(scale).toBeCloseTo(0.9, 2);
    expect(await ed.eval(kept), "a phone's zoom is not kept").toBe(null);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await cdp.detach();
    expect(
      await ed.eval<number[]>(
        `(() => { const r = document.getElementById("frame").getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; })()`
      ),
      "on a phone zoomed out in Edit mode, the page is smaller, in the middle"
    ).toEqual([20, 351]);
    await ed.press("ControlOrMeta+Digit0");
    await soon(scale).toBe(1);
    await soon(() => ed.frame<number>("innerWidth")).toBe(390);
    expect(await library()).toEqual(["own origin/erga/room.js", "own origin/erga/text.js"]);
    expect(await ergaScripts(page)).toEqual({ room: true, text: true, inline: 1 });
    expect(await ed.frame<number>(`${F}.querySelectorAll("erga-controls").length`), "the text editor is on the page one time").toBe(1);
    await ed.clickEnd("h2");
    await ed.type(" today");
    await soon(() => ed.disk(), DISK_MS).toContain("<h2>What changed today</h2>");
  });

  test("phone: quick actions open by default, Erga logo hidden for wider title; avatar toggles only account menu; page tap closes cards only", async () => {
    // Quiet as the editor starts: the whole bar fades, glass too, not its buttons alone (client/inline/viewer.css).
    await soon(() =>
      ed.eval<string>(
        `(() => { const b = document.querySelector(".chrome-top"); return getComputedStyle(b).opacity + " " + getComputedStyle(b.querySelector(".quick")).opacity })()`
      )
    ).toBe("0.55 1");
    // The title would not fit beside every button: the less used are in More (client/common/more.ts).
    const allActions = ["btn-edit", "btn-more", "me"];
    await soon(async () => (await look()).shown).toEqual(allActions);
    expect((await look()).shown).not.toContain("btn-new");
    await soon(async () => {
      const l = await look();
      return {
        menu: l.menu,
        navEndsBeforeTheButtons: l.navRight <= l.topLeft - 7.5,
        titleIn: l.titleIn && l.titleWidth > 30,
      };
    }).toEqual({ menu: false, navEndsBeforeTheButtons: true, titleIn: true });
    // Tapping the avatar opens only the account menu; tapping it again closes only the account menu. Quick actions stay open.
    await pressOn(page, ".me-slot .avatar");
    await soon(async () => (await look()).menu).toBe(true);
    expect((await look()).shown).toEqual(allActions);
    await pressOn(page, ".me-slot .avatar");
    await soon(async () => (await look()).menu).toBe(false);
    expect((await look()).shown).toEqual(allActions);
    // Document settings opens directly in one tap; a tap on the page closes the sheet while quick actions stay open.
    await pressOn(page, "#btn-more");
    await pressOn(page, '#more-menu [data-of="btn-settings"]');
    await soon(() => ed.eval<boolean>(`!!document.querySelector("#doc-settings:not([hidden])")`)).toBe(true);
    const sheet = await atRest(page, "#doc-settings");
    await page.mouse.click(390 / 2, sheet.y / 2 + 40);
    await soon(() => ed.eval<boolean>(`!!document.querySelector("#doc-settings:not([hidden])")`)).toBe(false);
    await soon(async () => (await look()).shown).toEqual(allActions);
    // Phone agent composer: placeholders stay single-line and unclipped, multi-line typing expands, and the backdrop veils #frame.
    await ed.eval(`window.ergaAgent.show(true, { focus: false })`);
    await soon(() => ed.eval<boolean>(`document.body.classList.contains("agent-open")`)).toBe(true);
    const composer = await ed.eval<{
      idleH: number;
      idleClip: boolean;
      longH: number;
      longClip: boolean;
      multiH: number;
      multiClip: boolean;
    }>(`(() => {
      const i = document.getElementById("agent-input");
      const saved = i.placeholder;
      const measure = () => ({ h: Math.round(i.getBoundingClientRect().height), clip: i.scrollHeight > i.clientHeight + 1 });
      const idle = measure();
      i.placeholder = "Add to what the agent is doing…";
      const long = measure();
      i.value = "First line\\nSecond line";
      i.dispatchEvent(new Event("input"));
      const multi = measure();
      i.value = "";
      i.placeholder = saved;
      i.dispatchEvent(new Event("input"));
      return { idleH: idle.h, idleClip: idle.clip, longH: long.h, longClip: long.clip, multiH: multi.h, multiClip: multi.clip };
    })()`);
    expect(composer.idleH).toBeLessThanOrEqual(40);
    expect(composer.idleClip).toBe(false);
    expect(composer.longH).toBeLessThanOrEqual(40);
    expect(composer.longClip).toBe(false);
    expect(composer.multiH).toBeGreaterThan(50);
    expect(composer.multiClip).toBe(false);
    await soon(() => ed.eval<number>(`Number(getComputedStyle(document.body, "::before").opacity)`)).toBe(1);
    // Voice Mode recovery on mobile: transient audio-capture keeps Voice Mode armed and recovers via backoff.
    await ed.eval(`(() => {
      const origS = window.SpeechRecognition, origW = window.webkitSpeechRecognition;
      const log = { starts: 0, aborts: 0, instances: [] };
      class StubRec {
        start() { log.starts++; log.instances.push(this); queueMicrotask(() => this.onstart?.()); }
        stop() { queueMicrotask(() => this.onend?.()); }
        abort() { log.aborts++; }
      }
      window.__voiceStub = { log, restore() { window.SpeechRecognition = origS; window.webkitSpeechRecognition = origW; delete window.__voiceStub; } };
      window.SpeechRecognition = window.webkitSpeechRecognition = StubRec;
    })()`);
    // Voice Mode is the pane's one mode: its composer has the paperclip, the waveform and Send, and no other control.
    const modeLabels = () =>
      page.locator("#agent-form button").evaluateAll((buttons) => buttons.map((b) => b.getAttribute("aria-label") ?? b.textContent));
    const labels = ["Attach files", "Voice Mode", "Send"];
    expect(await modeLabels()).toEqual(labels);
    expect(await page.locator("#agent-voice").getAttribute("title")).toBe("Voice Mode");
    await pressOn(page, "#agent-voice");
    await soon(() => ed.eval<string>(`document.getElementById("agent-voice").dataset.voice`)).toBe("listening");
    expect(await modeLabels()).toEqual(labels);
    expect(await page.locator("#agent-input").getAttribute("placeholder")).toBe("Voice Mode is listening…");
    await ed.eval(`(() => {
      const r = window.__voiceStub.log.instances[0];
      r.onerror?.({ error: "audio-capture" });
      r.onend?.();
    })()`);
    expect(
      await ed.eval<{ phase: string; pressed: string; hintHidden: boolean; aborts: number }>(
        `({ phase: document.getElementById("agent-voice").dataset.voice, pressed: document.getElementById("agent-voice").getAttribute("aria-pressed"), hintHidden: document.getElementById("agent-hint").hidden, aborts: window.__voiceStub.log.aborts })`
      )
    ).toEqual({ phase: "restarting", pressed: "true", hintHidden: true, aborts: 1 });
    await soon(() =>
      ed.eval<{ phase: string; starts: number; hintHidden: boolean }>(
        `({ phase: document.getElementById("agent-voice").dataset.voice, starts: window.__voiceStub.log.starts, hintHidden: document.getElementById("agent-hint").hidden })`
      )
    ).toEqual({ phase: "listening", starts: 2, hintHidden: true });
    // Voice Mode keeps its corner of the minimized button. Reduced motion makes these transitions immediate.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const markers = () =>
      page.evaluate(() => {
        const fab = document.getElementById("agent-fab")!;
        const rect = fab.getBoundingClientRect();
        return [...document.querySelectorAll("#agent > [class^=agent-fab-]")]
          .filter((el) => getComputedStyle(el).opacity == "1")
          .map((el) => {
            const r = el.getBoundingClientRect();
            const icon = el.querySelector(".voice-wave") ? "wave" : "?";
            const side = r.right <= rect.left + rect.width / 2 ? "left" : r.left >= rect.right - rect.width / 2 ? "right" : "overlap";
            return [icon, side, r.width, r.height, r.bottom <= innerHeight, getComputedStyle(el).pointerEvents];
          });
      });
    const wave = ["wave", "left", 22, 22, true, "none"];
    async function collapsed(expected: (string | number | boolean)[][], label: string) {
      await page.keyboard.press("ControlOrMeta+j");
      await soon(() => page.locator("#agent-fab").getAttribute("aria-expanded")).toBe("false");
      expect(await markers()).toEqual(expected);
      expect(await page.locator("#agent-fab").getAttribute("aria-label")).toBe("Open the agent (" + label + ")");
      await page.keyboard.press("ControlOrMeta+j");
      expect(await markers()).toEqual([]);
    }
    await collapsed([wave], "Voice Mode is on");
    await page.emulateMedia({ reducedMotion: null });
    // Space stops recording but leaves keyboard focus on the waveform.
    await page.locator("#agent-voice").press("Space");
    await soon(() =>
      ed.eval(`(() => {
      const b = document.getElementById("agent-voice"), css = getComputedStyle(b);
      return { phase: b.dataset.voice, pressed: b.ariaPressed, focus: b.matches(":focus-visible"),
        neutralRing: css.outlineColor === css.color && !b.getAnimations().length, placeholder: document.getElementById("agent-input").placeholder };
    })()`)
    ).toEqual({ phase: "off", pressed: "false", focus: true, neutralRing: true, placeholder: "Ask the agent…" });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await collapsed([], "⌘J");
    await page.emulateMedia({ reducedMotion: null });
    await ed.eval(`window.__voiceStub.restore()`);
    await ed.eval(`window.ergaAgent.show(false)`);
    await soon(() => ed.eval<boolean>(`document.body.classList.contains("agent-open")`)).toBe(false);
  });

  // Was Pete's complaint: around a canvas, the band behind the bars and the room beside the agent's pane were the
  // shell's, not the canvas. The canvas template takes what they cover itself (window.ergaInset).
  test("a canvas has the whole window, under the bars and the agent's pane; its tools and its view's middle stay in the part they leave clear", async ({
    tab,
  }) => {
    // (A new canvas has no text for Erga's editor: the page is ready when the canvas's own tools show.)
    const made = await fetch(`${s.root}/new?template=canvas`, { redirect: "manual" });
    const address = s.root + (made.headers.get("location") ?? "").replace(/[?&]edit=?$/, "");
    tab.strict = true;
    await tab.page.setViewportSize({ width: 1100, height: 800 });
    await agentClosed(tab.page);
    await tab.page.goto(`${address}?edit`);
    const canvas = editor(tab.page, { address, dir: "", file: "" });
    await soon(() => canvas.eval<number[]>(FRAME)).toEqual([0, 0]);
    expect(
      await canvas.eval<number[]>(`[document.getElementById("frame").offsetWidth, document.getElementById("frame").offsetHeight]`)
    ).toEqual([1100, 800]);
    /** The canvas's tools on the screen (the page has the whole window: its own coordinates), once they rest there. */
    const tools = `(() => { const t = ${F}.querySelector(".canvas-ui")?.shadowRoot?.querySelector(".ed:not([hidden]) .tools"); if (!t) return null; const r = t.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round); })()`;
    /** The canvas's point (its x) in the middle of the clear part right of `left`, as the camera shows it now. */
    const middle = (left: number) =>
      canvas.frame<number>(`Math.round(${(left + 1100) / 2} - new DOMMatrix(getComputedStyle(${F}.querySelector(".canvas")).transform).e)`);
    /** Whether the tools are in the clear part: below the bars, right of the pane (`left`), and in its middle. */
    const clear = async (left: number) => {
      const at = await canvas.frame<number[] | null>(tools);
      if (!at) return null;
      const [l, t, r, b] = at;
      return {
        belowTheBars: t >= 56,
        inTheWindow: r <= 1100 && b <= 800,
        besideThePane: l >= left,
        inTheMiddle: Math.abs((l + r) / 2 - (left + 1100) / 2) <= 1,
      };
    };
    const all = { belowTheBars: true, inTheWindow: true, besideThePane: true, inTheMiddle: true };
    const open = () => canvas.eval<boolean>(`document.body.classList.contains("agent-open")`);
    if (await open()) await canvas.eval(`window.ergaAgent.show(false)`);
    await soon(() => clear(0)).toEqual(all);
    // The view rests in the page's address: the canvas's point in the middle of the clear part.
    const noted = async () => Number(/^#@(-?\d+),/.exec(await canvas.frame<string>("location.hash"))?.[1]);
    await soon(async () => (await noted()) == (await middle(0))).toBe(true);
    const point = await middle(0);
    // The agent's pane opens over the canvas: the frame's box stays, and the camera moves the view's middle out from under it.
    await canvas.eval(`window.ergaAgent.show(true)`);
    await soon(open).toBe(true);
    const pane = await canvas.eval<number>(PANE);
    expect(pane).toBeGreaterThan(300);
    await soon(() => clear(pane)).toEqual(all);
    await soon(() => middle(pane)).toBe(point);
    expect(await canvas.eval<number[]>(FRAME)).toEqual([0, 0]);
  });
});
