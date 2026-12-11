// A reader opens a document: the page shows whole with its stylesheets, Erga's two bars sit in their places for the
// owner, a reader and someone signed out, on a desktop and on a phone, and links stay in the viewer. The pencil goes
// into the editor and back on the same page.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { editor, F, type Editor } from "../helpers/editor";
import { expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { agentPrompt } from "../../../client/common/agent-prompt";
import { newToken } from "../helpers/new-token";
import { runTool, textOf } from "../helpers/tools";
import {
  bars,
  docFrame,
  docShows,
  editorUp,
  GLASS,
  inDoc,
  openViewer,
  opensRight,
  recordSlide,
  slowSlide,
  site,
  styled,
  viewing,
  where,
  type Box,
} from "./viewer";
import { clickInPage, clickOn, pointerOnPage } from "../helpers/press";
import { stillAfter } from "./frames";
import { pagesFetch } from "../helpers/pages-fetch";

const s = await servers.main();

journey("a reader opens a document with several pages", () => {
  let page: Page, doc: Awaited<ReturnType<typeof site>>, ed: Editor;
  /** The owner's bars in the viewer, on a desktop. */
  let owner: Record<string, Box>;
  /**
   * A tab that a click opens: its address, once it has one; the tab closes. (A click that opens none fails here, in
   * words: the browser's own wait for a tab outlasts the test's limit, and said nothing.)
   */
  const opened = async (click: () => Promise<unknown>) => {
    let tab: Page | undefined;
    page.context().once("page", (p) => (tab = p));
    await click();
    const p = (await until(() => tab, 5000, "the click opens a new tab")) as Page;
    await until(() => p.url() != "about:blank", 5000, "the new tab has an address");
    const url = p.url();
    await p.close();
    return url;
  };
  const link = (name: string) => page.frameLocator("#frame").getByRole("link", { name, exact: true });
  /**
   * A click on a link of the page, with the pointer on the page first. (Was a flaky failure: just after the page's
   * frame showed again, a click went to the viewer, on its frame element, the link did nothing, and the step waited
   * for a tab until the test's limit: tests/e2e/helpers/press.ts, clickInPage.)
   */
  const follow = (name: string, how?: Parameters<typeof clickInPage>[2]) => clickInPage(page, link(name), how);
  /** A row of Connect an agent, open: "bridge", "mcp" or "token". */
  const way = (id: string) => page.locator(`erga-connect dialog[open] [data-way="${id}"]`);
  /** The details in the head of the blog's page, as the server lists them. */
  const head = async () =>
    ((await runTool(s.root, "ls", { document: doc.id })).result.entries as { path: string; head?: object }[]).find(
      (e) => e.path == "blog/index.html"
    )?.head;
  /** The document's title in the breadcrumbs, as the editor shows it; null while the viewer's shows. */
  const editorCrumb = () =>
    page.evaluate(() => {
      const e = document.getElementById("doc-title-text");
      return e?.checkVisibility() ? (e.textContent?.trim() ?? null) : null;
    });

  test("a page in a folder shows with its folder's stylesheet and the document's; the owner has the two bars", async ({ tab }) => {
    page = tab.page;
    // (Strict, for the whole journey: a request that the server refuses fails the step.)
    tab.strict = true;
    doc = await site(s);
    await openViewer(page, `${doc.address}/blog/spring-migration`);
    await expect.poll(() => styled(page)).toEqual({ h1: "Spring migration", color: "rgb(180, 40, 30)", width: "608px" });
    const view = await bars(page, "view");
    expect(view.glass).toEqual([GLASS, GLASS]);
    // Pete: "get rid of the "new document" quick action button. i never use it."
    expect(Object.keys(view.parts)).toEqual(["left", "right", "brand", "full", "edit", "agent", "documents", "me"]);
    // The editor's places: 6px and 8px from the sides, 8px from the top, 42px high.
    expect(view.parts.left).toMatchObject({ l: 6, t: 8, b: 50 });
    expect(view.parts.right).toMatchObject({ r: 1192, t: 8, b: 50 });
    // No +, no New menu; Clone is for someone with no pencil.
    expect(await page.locator(".erga-new-btn, #erga-new-menu, .erga-clone-button").count()).toBe(0);
    owner = view.parts;
  });

  // Pete: "when space is limited ... the breadcrumbs shhould go from this: erga > Documents > Page to Page > Subpage —
  // that should not change on hover".
  test("the breadcrumbs: the whole trail where it fits, else erga › then Documents › go; hover and Tab change nothing; a screen reader has them all", async () => {
    /** The crumbs that show; or where the title moved, if not to `x`. */
    const trail = (x?: number) =>
      page.evaluate((x) => {
        const nav = document.querySelector(".erga-crumbs")!;
        const shows = [...nav.children].filter((e) => (e as HTMLElement).offsetWidth > 1 && e.checkVisibility());
        const at = nav.querySelector(":scope > .erga-here > span")!.getBoundingClientRect().left;
        if (x != null && at != x) return `the title moved to ${at}`;
        return shows.map((e) => (e.matches(".erga-brand") ? "erga" : (e as HTMLElement).innerText.trim())).join(" ");
      }, x);
    /** The pointer on each of `qs`, then Tab (to `qs[0]`): the trail stays `want`, the title still. */
    const still = async (qs: string[], want: string) => {
      const at = await page.evaluate(() => document.querySelector(".erga-here > span")!.getBoundingClientRect().left);
      for (const q of qs) {
        await page.locator(`.erga-crumbs > ${q}`).hover();
        expect(await trail(at), `the pointer on ${q}`).toBe(want);
      }
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      for (let i = 0; i < 20 && !(await page.evaluate(() => !!document.activeElement?.closest(".erga-crumbs"))); i++)
        await page.keyboard.press("Tab");
      expect(await page.evaluate((q) => document.activeElement?.matches(`.erga-crumbs > ${q}`), qs[0])).toBe(true);
      expect(await trail(at), "the focus in the bar").toBe(want);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    };
    const WHOLE = "erga › Documents › Field guide › Spring migration",
      PAGE = "Field guide › Spring migration";
    await expect.poll(() => trail(), { message: "wide" }).toBe(WHOLE);
    await still([".erga-brand", ".erga-here"], WHOLE);
    // 900px, the agent's panel open: room for the page alone (about 240px).
    const was = page.viewportSize()!;
    await page.setViewportSize({ width: 900, height: was.height });
    await expect.poll(() => trail(), { message: "900px wide" }).toBe(WHOLE);
    await clickOn(page, "#agent-fab");
    await expect.poll(() => trail(), { message: "the panel open" }).toBe(PAGE);
    await until(() => page.evaluate(() => !document.getAnimations().some((a) => a.playState == "running")), 5000, "the bar's slide ends");
    await still([".erga-here", ".erga-sub"], PAGE);
    // A screen reader still reads erga and Documents.
    expect(await page.locator(".erga-crumbs").ariaSnapshot()).toMatch(/link "Erga"[\s\S]*link "Documents"[\s\S]*Field guide/);
    await clickOn(page, "#agent-close");
    await expect.poll(() => trail(), { message: "the panel closed" }).toBe(WHOLE);
    await page.setViewportSize(was);
  });

  test("a link opens the other page in the frame: the address follows, and the viewer does not load again", async () => {
    await page.evaluate(() => {
      (window as any).__same = true;
    });
    await follow("Blog");
    await expect.poll(async () => `${await where(page)} ${(await styled(page))?.h1}`).toBe(`${doc.path}/blog The blog`);
    expect(await page.evaluate(() => (window as any).__same)).toBe(true);
  });

  // A page in a folder asked for its files at the document's root first: a 404 at every render.
  // Pete: "have the "share" and "settings" buttons slide out to the right"
  test("the pencil opens the page shown in the editor, with its folder's stylesheet; settings, share to its right", async () => {
    await recordSlide(page);
    const slow = await slowSlide(page);
    await clickOn(page, ".erga-edit-button");
    // Mid-slide, a press on Share hits no button.
    expect(await slow.hit()).toBe("none");
    await expect.poll(async () => `${await where(page)} ${await editorUp(page)}`).toBe(`${doc.path}/blog?edit true`);
    ed = editor(page, { address: doc.address, dir: doc.dir, file: join(doc.dir, "blog/index.html") });
    await ed.loaded();
    expect(await ed.eval<string>(`ergaPage.pagePath`)).toBe("blog/index.html");
    expect(
      await ed.frame<string[]>(`(() => { const h = ${F}.querySelector("h1"); return [h.textContent, getComputedStyle(h).color]; })()`)
    ).toEqual(["The blog", "rgb(180, 40, 30)"]);
    await expect.poll(async () => (await bars(page, "edit")).parts.left?.l).toBe(6);
    await expect.poll(() => page.evaluate(() => document.getElementById("edit-group")!.classList.contains("settled"))).toBe(true);
    const edit = await bars(page, "edit");
    expect(edit.glass).toEqual([GLASS, GLASS]);
    for (const part of ["brand", "agent", "documents", "me"] as const) expect(edit.parts[part], part).toEqual(owner[part]);
    await opensRight(page, edit.parts, owner);
    expect(edit.parts.right.r).toBe(owner.right.r);
    expect([edit.parts.left.t, edit.parts.left.b, edit.parts.right.t, edit.parts.right.b]).toEqual([8, 50, 8, 50]);
  });

  test("in the editor, a click on a link in the text puts the caret there; a ⌘-click opens the page in the editor, in this tab; with Shift, in a new tab, and so does a link out of the document", async () => {
    await ed.settle();
    // Plain click and Shift-click on an editable link (even with target="_blank") stay in the editor.
    await inDoc(page, `document.querySelector("p a").setAttribute("target", "_blank")`);
    await follow("about us");
    await expect.poll(() => ed.caretIn("a")).toBe(true);
    expect(page.context().pages()).toHaveLength(1);
    const cursor = () => inDoc<string>(page, `getComputedStyle(document.querySelector("p a")).cursor`);
    expect(await cursor()).toBe("text");
    // Holding the follow-link modifier switches hovered editable links to pointer (terminal convention) and clears on release.
    const modKey = process.platform == "darwin" ? "Meta" : "Control";
    await page.keyboard.down(modKey);
    await expect.poll(cursor).toBe("pointer");
    await page.keyboard.up(modKey);
    await expect.poll(cursor).toBe("text");
    // The same key with the focus in the viewer's own controls, the pointer still on the link: the page hears it too.
    const held = () => inDoc<boolean>(page, `document.documentElement.hasAttribute("data-erga-mod")`);
    await link("about us").hover();
    await page.locator("#doc-title").focus();
    await page.keyboard.down(modKey);
    await expect.poll(held).toBe(true);
    await page.keyboard.up(modKey);
    await expect.poll(held).toBe(false);
    await follow("about us", { modifiers: ["Shift"] });
    expect(page.context().pages()).toHaveLength(1);
    // The pointer rests on the link: its tooltip, with the page's public address and the click that follows it.
    const tip = () => ed.controls<string>(`C.getElementById("tip").hidden ? "" : C.getElementById("tip").textContent`);
    // ⌘⇧-click follows the link in a new tab without clearing an existing selection.
    await ed.press("ControlOrMeta+a");
    const selBefore = await ed.frame<string>(`${F}.getSelection().toString()`);
    expect(selBefore.length).toBeGreaterThan(0);
    await pointerOnPage(page, 5, 300);
    await link("about us").hover();
    await expect.poll(tip).toMatch(new RegExp(`^${new URL(doc.address).host}/.*about(⌘|Ctrl)-click to open$`));
    expect(await opened(() => follow("about us", { modifiers: ["ControlOrMeta", "Shift"] }))).toBe(`${doc.address}/about`);
    expect(await ed.frame<string>(`${F}.getSelection().toString()`)).toBe(selBefore);
    expect(await tip()).toBe("");
    // ⌘-click: the page opens in the editor, in this tab; Back returns, in the editor too.
    await follow("about us", { modifiers: ["ControlOrMeta"] });
    await expect
      .poll(async () => `${await where(page)} ${await inDoc(page, `document.querySelector("h1").textContent`)}`)
      .toBe(`${doc.path}/about?edit About us`);
    expect(page.context().pages()).toHaveLength(1);
    await page.evaluate(() => history.back());
    await expect
      .poll(async () => `${await where(page)} ${await inDoc(page, `document.querySelector("h1").textContent`)}`)
      .toBe(`${doc.path}/blog?edit The blog`);
    await ed.loaded();
    // Out of the document (/documents, and with the server's name): Erga's page, never in the frame.
    for (const name of ["Docs", "Full docs"]) expect(await opened(() => follow(name)), name).toBe(`${s.root}/documents`);
    expect(`${await where(page)} ${await ed.textOf("h1")}`).toBe(`${doc.path}/blog?edit The blog`);
  });

  // (Its on and off in the tab's history, with Back and Forward: reader-history.e2e.ts.)
  test("the pencil leaves the editor: the address follows, and the viewer does not load again", async () => {
    await page.locator("#btn-edit").click();
    await expect.poll(async () => `${await where(page)} ${await viewing(page)}`).toBe(`${doc.path}/blog true`);
    await expect.poll(() => page.getAttribute(".erga-edit-button", "aria-pressed")).toBe("false");
    expect(await page.evaluate(() => (window as any).__same)).toBe(true);
    expect((await styled(page))?.h1).toBe("The blog");
  });

  test("⌘P prints the page in the frame, from the bars and from the page; in print, the bars hide", async () => {
    const frame = docFrame(page)!;
    // The page's own print, counted (the test's browser shows no print dialog).
    await frame.evaluate(`window.print = () => { window.__printed = (window.__printed || 0) + 1; }`);
    const printed = () => frame.evaluate<number>(`window.__printed || 0`);
    await page.locator(".erga-crumbs").click({ position: { x: 4, y: 4 } });
    await page.keyboard.press("ControlOrMeta+p");
    await expect.poll(printed).toBe(1);
    await pointerOnPage(page, 600, 600);
    await page.mouse.click(600, 600);
    await page.keyboard.press("ControlOrMeta+p");
    await expect.poll(printed).toBe(2);
    // The browser's own Print: no bars, and the page from the sheet's top.
    const look = () =>
      page.evaluate(() => ({
        bars: [...document.querySelectorAll(".erga-crumbs, .erga-view-buttons")].some((e) => e.getClientRects().length > 0),
        top: document.getElementById("frame")!.getBoundingClientRect().top,
      }));
    expect((await look()).bars).toBe(true);
    await page.emulateMedia({ media: "print" });
    expect(await look()).toEqual({ bars: false, top: 0 });
    await page.emulateMedia({ media: null });
    // In the page, the editor's own parts (carets, controls, comments) never print.
    expect(
      await frame.evaluate<boolean>(`[...document.querySelectorAll("style[data-erga]")].some((s) => /@media print/.test(s.textContent))`)
    ).toBe(true);
  });

  test("viewing, ⌘+, ⌘− and a pinch zoom the page only, with the focus in the page or in the bars; the bar shows the level; ⌘0 goes back to 100%, and at 100% leaves the key to the browser", async () => {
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
    expect(start).toMatchObject({ scale: 1, level: null, window: 1 });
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

  test("zoomed, the level in the bar opens the zoom menu: − and + step, a level sets it and closes it, Escape closes it; a screen reader hears the level; on a phone the level shows in the corner and opens the menu", async () => {
    const level = () =>
      page.evaluate(() => {
        const b = document.getElementById("btn-zoom");
        return b?.checkVisibility() ? b.textContent : null;
      });
    const pill = () =>
      page.evaluate(() => {
        const b = document.getElementById("zoom-pill");
        return b?.checkVisibility() ? b.textContent : null;
      });
    const menu = () => page.evaluate(() => document.getElementById("zoom-menu")?.checkVisibility() ?? false);
    const said = () => page.evaluate(() => document.getElementById("zoom-said")?.textContent);
    await page.locator(".erga-crumbs").click({ position: { x: 4, y: 4 } });
    await page.keyboard.press("ControlOrMeta+Equal");
    await expect.poll(level).toBe("110%");
    await expect.poll(said).toBe("Zoom 110%");
    await clickOn(page, "#btn-zoom");
    await expect.poll(menu).toBe(true);
    await clickOn(page, "#zoom-menu .zm-in");
    await expect.poll(level).toBe("125%");
    expect(await menu()).toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(menu).toBe(false);
    await clickOn(page, "#btn-zoom");
    await clickOn(page, '#zoom-menu [data-level="0.75"]');
    await expect.poll(level).toBe("75%");
    await expect.poll(menu).toBe(false);
    // A phone: no room in the bar; the level shows in the corner opposite the agent FAB, and opens the same menu.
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
    await clickOn(page, "#zoom-pill");
    await expect.poll(menu).toBe(true);
    await clickOn(page, '#zoom-menu [data-level="1"]');
    await expect.poll(pill).toBe(null);
    await page.setViewportSize({ width: 1200, height: 800 });
    await expect.poll(level).toBe(null);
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

  test("Connect an agent copies the MCP prompt, or a prompt with a token for this document and the time picked; the token works", async () => {
    const origin = s.root;
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const copied = () => page.evaluate(() => navigator.clipboard.readText());
    expect(await page.getAttribute(".erga-agent-share", "data-tip")).toBe("Connect an agent");
    await clickOn(page, ".erga-agent-share");
    await way("mcp").locator(".head").click();
    await way("mcp").locator(".copy").click();
    await expect.poll(() => way("mcp").locator(".copy").textContent()).toBe("Copied ✓");
    expect(await copied()).toBe(agentPrompt(new URL(doc.address).pathname, origin));
    // The token's row closes the MCP row. Its token is made at Copy, and the dialog never shows it.
    await way("token").locator(".head").click();
    expect(await way("mcp").locator(".detail").isHidden()).toBe(true);
    await way("token").locator("select").selectOption("24");
    expect(await way("token").locator("pre").textContent()).toContain("Bearer <a new token> (valid 1 day)");
    await way("token").locator(".copy").click();
    await expect.poll(() => way("token").locator(".copy").textContent()).toBe("Copied ✓");
    const prompt = await copied();
    expect(prompt.split(" a.")[0]).toBe(`Use Erga's API to work on ${doc.address}.\nHeader: Authorization: Bearer`);
    expect(prompt).toContain(`GET ${origin}/api/tools lists tools`);
    const token = prompt.match(/Bearer (\S+)/)![1];
    const mine = (await runTool(origin, "whoami", {}, { token })).result.token as {
      label: string;
      scope: string;
      document?: string;
      expires: string;
    };
    expect([mine.label, mine.scope, mine.document]).toEqual(["Connect an agent", "document", doc.id]);
    const left = Date.parse(mine.expires) - Date.now();
    expect(left > 23.9 * 3600_000 && left <= 24 * 3600_000).toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(() => page.locator("erga-connect dialog").evaluate((d: HTMLDialogElement) => d.open)).toBe(false);
  });

  test("a link written as the page's Erga address opens that page in the frame; a ⌘-click or a middle click opens a page's address in a new tab", async () => {
    await follow("About");
    await expect.poll(async () => `${await where(page)} ${(await styled(page))?.h1}`).toBe(`${doc.path}/about About us`);
    expect(await page.evaluate(() => (window as any).__same)).toBe(true);
    expect(page.context().pages()).toHaveLength(1);
    expect(await opened(() => follow("A post", { modifiers: ["ControlOrMeta"] }))).toBe(`${doc.address}/blog/spring-migration`);
    expect(await opened(() => follow("Blog", { button: "middle" }))).toBe(`${doc.address}/blog`);
    expect(`${await where(page)} ${(await styled(page))?.h1}`).toBe(`${doc.path}/about About us`);
  });

  // Before, the tab said "Not found", or showed the page with no viewer around it (erga.dev, 30 November).
  test("a tab at an address of the pages origin lands on the page in Erga's viewer: an Erga address that the page's script opens, and a page's own address under its pass", async () => {
    // (The app's host as the server names it for a pages origin: localhost, on its port.)
    const erga = s.root.replace("127.0.0.1", "localhost");
    /** The address of the tab that `open` opens, once the viewer there shows the page with `heading`; the tab closes. */
    const lands = async (open: () => Promise<unknown>, heading: string) => {
      const tab = page.context().waitForEvent("page");
      await open();
      const p = await tab;
      await docShows(p, heading);
      const at = p.url();
      await p.close();
      return at;
    };
    expect(await lands(() => docFrame(page)!.evaluate((to) => void window.open(to), `${doc.path}/blog?x=1#top`), "The blog")).toBe(
      `${erga}${doc.path}/blog?x=1#top`
    );
    // The link's address as the browser has it, for "Open Link in New Tab" and "Copy Link Address": clean public path (no /t/ pass).
    const own = await link("A post").evaluate((a: HTMLAnchorElement) => a.href);
    expect(new URL(own).pathname).toBe(`${doc.path}/blog/spring-migration.html`);
    expect(await lands(() => page.evaluate((to) => void window.open(to), own), "Spring migration")).toBe(
      `${erga}${doc.path}/blog/spring-migration`
    );
    expect(`${page.context().pages().length} ${await where(page)}`).toBe(`1 ${doc.path}/about`);
  });

  test("from the reader, the pencil to the first edit: typing edits the page's own file", async () => {
    await page.evaluate(() => history.back());
    await expect.poll(async () => `${await where(page)} ${(await styled(page))?.h1}`).toBe(`${doc.path}/blog The blog`);
    // A plain page, which links none of Erga's styles: read, it has no typeface of Erga's. The editor brings the one of
    // its controls (Erga Inter) as it starts, and it loads.
    const inter = `[...${F}.fonts].filter((f) => f.family.replace(/["']/g, "") == "Erga Inter")`;
    expect(await ed.frame<number>(`${inter}.length`)).toBe(0);
    await clickOn(page, ".erga-edit-button");
    await ed.loaded();
    await ed.settle();
    await expect
      .poll(() => ed.frame<boolean>(`${F}.fonts.load('500 13px "Erga Inter"').then(() => ${inter}.some((f) => f.status == "loaded"))`))
      .toBe(true);
    await ed.clickEnd("p");
    await ed.press("End");
    await ed.type(" Edited here.");
    await expect.poll(() => ed.textOf("p")).toBe("Every post, newest first. Edited here.");
    await expect.poll(() => ed.disk()).toContain("newest first. Edited here.</p>");
  });

  test("the owner sets the page's title, description and icon in Page details: the tab, the settings and a reader's first answer show them", async () => {
    const TITLE = "Pete's <Page>",
      ABOUT = "Everything about the page.",
      ICON = "../assets/owl.svg";
    await clickOn(page, "#btn-settings");
    await page.locator("#ds-page-edit").click();
    const dialog = page.locator("#erga-page-head");
    await dialog.waitFor();
    // The title box has the focus, with the page's title: the owner types over it, then Tab to the description.
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText(TITLE);
    await page.keyboard.press("Tab");
    await page.keyboard.insertText(ABOUT);
    // (The icon is a file of the document, from the page's own folder.)
    await page.locator("#ph-icon").fill(ICON);
    expect(await dialog.locator(".ph-tab-title").textContent()).toBe(TITLE);
    expect(await dialog.locator(".ph-desc").textContent()).toBe(ABOUT);
    await dialog.locator(".ph-save").click();
    await dialog.waitFor({ state: "detached" });
    // The page's source has the tags, and the tab follows the page's head at once.
    await expect.poll(head).toEqual({ title: TITLE, description: ABOUT, icon: ICON });
    await expect.poll(() => page.title()).toBe(TITLE);
    await expect
      .poll(() => page.evaluate(() => document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href ?? ""))
      .toMatch(/\/assets\/owl\.svg$/);
    // Page details in the settings show them, with Edit.
    await clickOn(page, "#btn-settings");
    await expect.poll(() => page.locator("#ds-page-tab").textContent()).toBe(TITLE);
    expect(await page.locator("#ds-page-desc").textContent()).toBe(ABOUT);
    await expect.poll(() => page.evaluate(() => document.querySelector<HTMLImageElement>("#ds-page-tab img")?.naturalWidth ?? 0)).toBe(120);
    expect(await page.locator("#ds-page-edit").textContent()).toBe("Edit");
    // A reader's (or a link preview's) first answer has them in the viewer's own head.
    const html = await (await fetch(`${doc.address}/blog`)).text();
    expect(html).toContain("<title>Pete&#39;s &lt;Page&gt;</title>");
    expect(html).toContain(`<meta name="description" content="${ABOUT}">`);
    expect(html).toMatch(/<link rel="icon" href="[^"]+\/assets\/owl\.svg">/);
  });

  test("the page's details empty again: the tab shows the document's title", async () => {
    await page.keyboard.press("Escape");
    expect(
      (await runTool(s.root, "set_head", { document: doc.id, path: "blog/index.html", title: "", description: "", icon: "" })).result.head
    ).toEqual({});
    await expect.poll(() => page.title()).not.toBe("Pete's <Page>");
  });

  // (After the steps that change the page's head: while an agent works, and for 8 s after its last call, the editor
  // does not make the page afresh, so a new icon would reach the tab only then.)
  test("an agent's eval_in_page reads the page that the editor shows, changes nothing, and has a time limit", async () => {
    const { token } = await newToken(s.root, { label: "Reader journey" });
    const evalInPage = async (args: object) => {
      const r = await runTool(s.root, "eval_in_page", { document: doc.id, ...args }, { token });
      return { ok: r.ok, text: r.ok ? textOf(r.result) : (r.error ?? "") };
    };
    // The agent's expression runs in that page (path names it); one that never ends stops at its time limit.
    const [read, stuck] = await Promise.all([
      evalInPage({
        path: "blog/index.html",
        expression: `({ color: getComputedStyle(document.querySelector("h1")).color, h1: document.querySelector("h1").getBoundingClientRect().height > 0 })`,
      }),
      evalInPage({ expression: "new Promise(() => {})", timeout: 200 }),
    ]);
    expect([read.ok, read.text.startsWith('{"color":"rgb(180, 40, 30)","h1":true}')], read.text).toEqual([true, true]);
    expect(stuck.ok).toBe(false);
    expect(stuck.text).toMatch(/didn't finish within 200 ms/);
    // It changes nothing: not the document, and not the page that the person has open.
    const before = await ed.source();
    const meddled = await evalInPage({ path: "blog/index.html", expression: `document.querySelector("h1").textContent = "Meddled"` });
    expect([meddled.ok, meddled.text.startsWith('"Meddled"')], meddled.text).toEqual([true, true]);
    await ed.settle();
    expect(await ed.source()).toBe(before);
    await expect.poll(() => ed.disk()).toBe(before);
    expect(await ed.textOf("h1")).toBe("The blog");
  });

  test("on a phone, quick actions stay open and Erga logo hides; avatar toggles only the account menu; the editor's bar is the same", async () => {
    const shown = async (mode: "view" | "edit") => Object.keys((await bars(page, mode)).parts);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${doc.address}/blog`);
    await expect.poll(async () => (await styled(page))?.h1).toBe("The blog");
    // Quick actions are open by default, and the Erga logo is hidden so the document title gets full width.
    await expect.poll(() => shown("view")).toEqual(["left", "right", "full", "edit", "agent", "documents", "me"]);
    await expect
      .poll(
        async () => {
          const open = (await bars(page, "view")).parts;
          return open.left.r <= open.right.l - 7.5;
        },
        { message: "the breadcrumbs' bar ends before the buttons' bar" }
      )
      .toBe(true);
    const atRest = (await bars(page, "view")).parts;
    const me = atRest.me;
    // Tapping the avatar opens only the account menu; tapping it again closes it. Quick actions stay open.
    await page.mouse.click((me.l + me.r) / 2, (me.t + me.b) / 2);
    expect(await page.evaluate(() => !document.querySelector<HTMLElement>(".erga-account-menu")!.hidden)).toBe(true);
    expect((await bars(page, "view")).parts.me, "the avatar stays where it is").toEqual(me);
    await page.mouse.click((me.l + me.r) / 2, (me.t + me.b) / 2);
    expect(await page.evaluate(() => document.querySelector<HTMLElement>(".erga-account-menu")!.hidden)).toBe(true);
    expect(await shown("view")).toEqual(["left", "right", "full", "edit", "agent", "documents", "me"]);
    // ?edit opens the editor as the page loads, with quick actions open and logo hidden.
    await page.goto(`${doc.address}/blog?edit`);
    await expect.poll(async () => `${await where(page)} ${await editorUp(page)}`).toBe(`${doc.path}/blog?edit true`);
    await expect.poll(() => shown("edit")).toEqual(["left", "right", "full", "edit", "settings", "share", "agent", "documents", "me"]);
    const edit = (await bars(page, "edit")).parts;
    expect(edit.brand).toBeUndefined();
    expect(edit.me, "me").toEqual(atRest.me);
    expect([edit.left.l, edit.left.t, edit.left.b]).toEqual([atRest.left.l, atRest.left.t, atRest.left.b]);
  });

  test("a reader always has Erga's bars, as an editor has; a reader and someone signed out have the buttons that apply to them in the owner's places", async ({
    tab,
  }) => {
    await page.setViewportSize({ width: 1200, height: 760 });
    const share = (args: object) => runTool(s.root, "share_document", { document: doc.id, ...args });
    expect((await share({ login: "*", role: "viewer" })).ok).toBe(true);
    expect((await share({ login: "ed", role: "editor" })).ok).toBe(true);
    /** What `who` sees: whether the buttons' bar shows, and where the page's frame starts. */
    const view = async (who: string) => {
      await page.goto(`${doc.address}?user=${who}`);
      await expect.poll(async () => (await styled(page))?.h1).toBe("Field guide");
      return page.evaluate(() => ({
        bars: !!document.querySelector(".erga-view-buttons")?.getClientRects().length,
        top: document.getElementById("frame")!.getBoundingClientRect().top,
      }));
    };
    // The viewer always shows the bars. A reader: no pencil; Share with an agent, Documents and the avatar where the
    // owner has them.
    expect((await view("ed")).bars, "an editor").toBe(true);
    expect((await view("reader")).bars, "a reader").toBe(true);
    const reader = await bars(page, "view");
    expect(reader.glass).toEqual([GLASS, GLASS]);
    expect(Object.keys(reader.parts)).toEqual(["left", "right", "brand", "full", "clone", "agent", "documents", "me"]);
    for (const part of ["brand", "agent", "documents", "me"] as const) expect(reader.parts[part], part).toEqual(owner[part]);
    // Signed out, by its share link (where the admin lets that): the breadcrumbs are Erga › the document; the sign-in
    // circle where the avatar is.
    const cookie = `erga_signed_out_${new URL(s.root).port}`;
    expect((await runTool(s.root, "set_access", { action: "signed_out", on: true })).ok).toBe(true);
    const link = (await share({ login: "/s", role: "viewer" })).result.link as string;
    await page.context().addCookies([{ name: cookie, value: "1", url: s.root }]);
    try {
      await page.goto(link);
      await expect.poll(async () => (await styled(page))?.h1).toBe("Field guide");
      const out = await bars(page, "view");
      expect(out.glass).toEqual([GLASS, GLASS]);
      expect(Object.keys(out.parts)).toEqual(["left", "right", "brand", "full", "clone", "agent", "me"]);
      expect(out.parts.me).toEqual(owner.me);
      expect(out.parts.brand).toEqual(owner.brand);
      expect(
        await page.evaluate(() =>
          [...document.querySelectorAll(".erga-crumbs > :not(.erga-sep, [hidden])")].map((e) => e.textContent!.trim())
        )
      ).toEqual(["Erga", "Field guide"]);
    } finally {
      await page.context().clearCookies();
      // (The link's page asks ls first, as someone signed in: signed out that is a 401, and then the link opens it.)
      tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/status of 401/.test(e)));
      expect((await share({ login: "/s", role: "none" })).ok).toBe(true);
      expect((await runTool(s.root, "set_access", { action: "signed_out", on: false })).ok).toBe(true);
    }
  });

  // A folder on disk had its <title>, "A deck", or "Untitled" in the viewer's breadcrumbs.
  test("a deck's breadcrumb says its first heading, Launch plan, in the viewer and in the editor", async () => {
    await page.goto((await s.fixture("slides")).address);
    await expect
      .poll(() => page.evaluate(() => document.querySelector(".erga-crumbs .erga-here > span")?.textContent?.trim() ?? null))
      .toBe("Launch plan");
    await clickOn(page, ".erga-edit-button");
    await expect.poll(editorCrumb).toBe("Launch plan");
  });

  // Pete: on a page of the document other than its own, the breadcrumbs said only the document's title.
  test("a page other than the document's own: a last crumb with its name (its first heading, else its <title>, else its file's name) follows the links and Back, viewing and editing; the document's title goes to its own page, its caret opens the pages", async () => {
    const LONG = "A field guide to the owls of the northern forests, at night and in the day, with their calls";
    const made = await runTool<{ id: string; address: string }>(s.root, "create_document", {
      title: "Crumbs of a site",
      files: {
        "index.html": `<title>Home</title><h1>Home</h1><p><a href="guide/">Next</a></p>`,
        "guide/index.html": `<title>Guide's tab</title><h1>${LONG}</h1><p><a href="../notes.html">Next</a></p>`,
        "notes.html": `<title>Notes</title><p>No heading. <a href="plain-page.html">Next</a></p>`,
        "plain-page.html": `<p>Nothing to name it.</p>`,
      },
    });
    expect(made.error).toBeUndefined();
    const at = made.result!.address;
    /** The last crumb: its words, and whether an ellipsis cuts them; null while it isn't shown. */
    const sub = () =>
      page.evaluate(() => {
        const c = document.querySelector(".erga-crumbs .erga-sub"),
          t = c?.querySelector("span");
        return c && t && getComputedStyle(c).display != "none" ? [t.textContent, t.scrollWidth > t.clientWidth] : null;
      });
    const home = () => until(() => page.evaluate((a) => location.pathname == a, at), 5000, "the title goes to the document's own page");
    await page.goto(s.root + at);
    await expect.poll(sub, { message: "the document's own page: no last crumb" }).toBe(null);
    await follow("Next");
    await expect.poll(sub).toEqual([LONG, true]);
    expect(await where(page)).toBe(`${at}/guide`);
    expect(await page.evaluate(() => document.querySelector(".erga-tree-btn span")?.textContent)).toBe("Crumbs of a site");
    await follow("Next");
    await expect.poll(sub).toEqual(["Notes", false]);
    await follow("Next");
    await expect.poll(sub).toEqual(["plain-page", false]);
    await page.goBack();
    await expect.poll(sub).toEqual(["Notes", false]);
    await clickOn(page, ".erga-tree-btn .erga-caret");
    await until(
      () => page.evaluate(() => !!document.querySelector('#erga-tree .et-row[data-path="index.html"]')),
      5000,
      "the caret opens the pages"
    );
    await page.keyboard.press("Escape");
    await clickOn(page, ".erga-tree-btn span");
    await home();
    await expect.poll(sub).toBe(null);

    // Editing (the pencil, from the next page): the same crumb, which follows the editor's own moves between pages.
    await follow("Next");
    await expect.poll(sub).toEqual([LONG, true]);
    await clickOn(page, ".erga-edit-button");
    await until(() => editorUp(page), 10_000, "the editor is up");
    await expect.poll(sub).toEqual([LONG, true]);
    await clickOn(page, "#doc-title .nav-caret");
    const plain = '#pages .et-row[data-path="plain-page.html"] .et-name';
    await until(() => page.evaluate((p) => !!document.querySelector(p), plain), 5000, "the caret opens the pages");
    await clickOn(page, plain);
    await expect.poll(sub).toEqual(["plain-page", false]);
    await clickOn(page, "#doc-title-text");
    await home();
    await expect.poll(sub).toBe(null);
    expect(await page.evaluate(() => document.getElementById("pages")!.hidden)).toBe(true);
  });

  test("every app page has Connect an agent in its bar: on Documents its MCP prompt opens Documents, and its token is for the person's documents", async () => {
    // (The agent's pane on a page outside a document: at the left with the person's width, whichever side a document
    // has it on, and with its grip.)
    await page.evaluate(() => localStorage.setItem("erga:layout:v1", JSON.stringify({ order: ["doc", "agent"], agentWidth: 440 })));
    await page.goto(`${s.root}/documents`);
    expect(
      await page.evaluate(() => {
        localStorage.removeItem("erga:layout:v1");
        return [document.documentElement.style.getPropertyValue("--agent-w"), document.body.classList.contains("agent-right")];
      })
    ).toEqual(["440px", false]);
    await expect.poll(() => page.locator(".agent-resize").count()).toBe(1);
    await clickOn(page, ".erga-agent-share");
    await way("mcp").locator(".head").click();
    await way("mcp").locator(".copy").click();
    await expect.poll(() => way("mcp").locator(".copy").textContent()).toBe("Copied ✓");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(agentPrompt("/documents", s.root));
    expect(await way("token").locator(".head span span").textContent()).toBe("Give your agent a temporary token for your documents.");
    // On an admin page, the token is for admin access.
    await page.goto(`${s.root}/admin`);
    await clickOn(page, "#btn-share");
    expect(await way("token").locator(".head span span").textContent()).toBe("Give your agent a temporary admin token for Erga's API.");
  });

  test("a page two folders down shows whole at its own address on the document's origin: its stylesheet, image and font come from the folders above", async ({
    tab,
  }) => {
    // (In the viewer's frame: a tab at the page's own address there goes to the viewer too.)
    await page.goto(`${doc.address}/blog/drafts/owls`);
    const look = () =>
      inDoc(
        page,
        `(async () => {
          if (document.readyState != "complete") return null;
          await document.fonts.ready;
          const img = document.getElementById("owl");
          return {
            width: getComputedStyle(document.body).maxWidth,
            image: img.complete ? img.naturalWidth : 0,
            font: [...document.fonts].some((f) => f.family.replace(/["']/g, "") == "Field" && f.status == "loaded"),
          };
        })()`
      );
    await expect.poll(look).toEqual({ width: "608px", image: 120, font: true });
    // Frame runs at the document's clean public path (no /t/ pass, no ?erga-pass=), with frozen window.erga ready.
    expect(
      await inDoc(
        page,
        `({
          path: location.pathname,
          search: location.search,
          frozen: Object.isFrozen(window.erga),
          address: window.erga?.address,
          page: window.erga?.page,
          root: window.erga?.url("../../index.html"),
          blog: window.erga?.url("../index.html"),
          asset: window.erga?.url("../../style.css"),
        })`
      )
    ).toEqual({
      path: `${doc.path}/blog/drafts/owls.html`,
      search: "",
      frozen: true,
      address: doc.address,
      page: "blog/drafts/owls.html",
      root: doc.address,
      blog: `${doc.address}/blog`,
      asset: `${doc.address}/style.css`,
    });
    const copiedPage = await inDoc<string>(page, "location.href");
    const copiedCss = new URL("../../style.css", copiedPage!).href;
    expect(copiedPage).not.toContain("/t/");
    expect(copiedPage).not.toContain("erga-pass");

    // Dynamic erga-head favicon routes through same-origin /d/<id>/doc/, never the pages origin.
    await inDoc(
      page,
      `(() => { const l = document.createElement("link"); l.rel = "icon"; l.href = "../../images/owl.png"; document.head.append(l); })()`
    );
    await expect
      .poll(() => page.evaluate(() => document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.getAttribute("href")))
      .toBe(`/d/${doc.id}/doc/images/owl.png`);

    // Inline PDF on erga.dev (no sandbox) and styled in-frame 404 with link back to index.html.
    writeFileSync(join(doc.dir, "notes.pdf"), "%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
    const pdfRes = (await until(
      async () => {
        const r = await fetch(`${doc.address}/notes.pdf`);
        return r.status == 200 ? r : null;
      },
      5_000,
      "inline PDF served on app origin"
    ))!;
    expect([
      pdfRes.status,
      pdfRes.headers.get("content-type"),
      pdfRes.headers.get("content-disposition"),
      pdfRes.headers.get("content-security-policy"),
    ]).toEqual([200, "application/pdf", "inline", "default-src 'none'; frame-ancestors 'self'"]);
    await inDoc(page, `location.assign("no-such-page.html")`);
    await expect.poll(() => inDoc<string>(page, `document.body?.innerText ?? ""`)).toContain("This document has no page here.");
    await clickInPage(page, page.frameLocator("#frame").getByRole("link", { name: "Open index.html" }));
    await expect.poll(async () => (await styled(page))?.h1).toBe("Field guide");

    // Copied link opened without auth: raw fetch gets 403, a pages-origin tab gets only the public loader (zero cookies,
    // zero document content) which redirects to the app host, and the app host redirects signed-out tabs to /auth/sign-in.
    expect((await runTool(s.root, "share_document", { document: doc.id, login: "*", role: "none" })).status).toBe(200);
    expect((await pagesFetch(copiedPage!)).status).toBe(403);
    expect((await pagesFetch(copiedCss)).status).toBe(403);
    for (const copied of [copiedPage!, copiedCss]) {
      const tabHop = await pagesFetch(copied, { "Sec-Fetch-Dest": "document" });
      expect(tabHop.status).toBe(200);
      expect(tabHop.headers.getSetCookie()).toEqual([]);
      expect(await tabHop.text()).toContain("erga-pf-boot");
      const signInHop = await fetch(`${s.root}${new URL(copied).pathname}`, {
        headers: { Cookie: `erga_signed_out_${s.port}=1` },
        redirect: "manual",
      });
      expect(signInHop.status).toBe(302);
      expect(signInHop.headers.get("location")).toMatch(/^\/auth\/sign-in\?next=/);
    }
    // Clear the intentional 404 console error from navigating to no-such-page.html.
    tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/status of 404/.test(e)));
  });
});
