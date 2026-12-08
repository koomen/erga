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
import { diff, layout, layoutOk, type Layout } from "./band";
import { bars, docFrame, docShows, editorUp, GLASS, inDoc, openViewer, site, styled, viewing, where, type Box } from "./viewer";
import { clickInPage, clickOn, pointerOnPage } from "../helpers/press";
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
    expect(Object.keys(view.parts)).toEqual(["left", "right", "brand", "new", "full", "edit", "agent", "documents", "me"]);
    // The editor's places: 6px and 8px from the sides, 8px from the top, 42px high.
    expect(view.parts.left).toMatchObject({ l: 6, t: 8, b: 50 });
    expect(view.parts.right).toMatchObject({ r: 1192, t: 8, b: 50 });
    // Clone is the New menu's last item, not a button.
    expect(
      await page.evaluate(() => [
        !!document.querySelector(".erga-clone-button"),
        document.querySelector(".erga-new-menu a:last-child b")?.textContent,
      ])
    ).toEqual([false, "Clone"]);
    owner = view.parts;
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
  test("the pencil opens the page shown in the editor, with its folder's stylesheet; the bars stay where they are", async () => {
    await clickOn(page, ".erga-edit-button");
    await expect.poll(async () => `${await where(page)} ${await editorUp(page)}`).toBe(`${doc.path}/blog?edit true`);
    ed = editor(page, { address: doc.address, dir: doc.dir, file: join(doc.dir, "blog/index.html") });
    await ed.loaded();
    expect(await ed.eval<string>(`ergaPage.pagePath`)).toBe("blog/index.html");
    expect(
      await ed.frame<string[]>(`(() => { const h = ${F}.querySelector("h1"); return [h.textContent, getComputedStyle(h).color]; })()`)
    ).toEqual(["The blog", "rgb(180, 40, 30)"]);
    // (Share and Document settings open out of the pencil: the bar grows to the left.)
    await expect.poll(async () => (await bars(page, "edit")).parts.left?.l).toBe(6);
    const edit = await bars(page, "edit");
    expect(edit.glass).toEqual([GLASS, GLASS]);
    for (const part of ["brand", "edit", "agent", "documents", "me"] as const) expect(edit.parts[part], part).toEqual(owner[part]);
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

  test("the pencil leaves the editor, and Back and Forward go in and out of it: the address follows, and the viewer does not load again", async () => {
    await page.locator("#btn-edit").click();
    await expect.poll(() => where(page)).toBe(`${doc.path}/blog`);
    await expect.poll(() => page.getAttribute(".erga-edit-button", "aria-pressed")).toBe("false");
    await page.evaluate(() => history.back());
    await expect.poll(async () => `${await where(page)} ${await editorUp(page)}`).toBe(`${doc.path}/blog?edit true`);
    await page.evaluate(() => history.forward());
    await expect.poll(async () => `${await where(page)} ${await viewing(page)}`).toBe(`${doc.path}/blog true`);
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
    // A pinch on the trackpad over the page: ctrl with the wheel, in small steps.
    await page.mouse.move(600, 600);
    await page.keyboard.down("Control");
    for (let i = 0; i < 5; i++) await page.mouse.wheel(0, -10);
    await page.keyboard.up("Control");
    await expect.poll(async () => (await look()).scale).toBeGreaterThan(1.5);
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

  test("on a touch screen, two fingers spread on the page zoom the document, not the window; at rest it is laid out again", async () => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    const look = () =>
      page.evaluate(() => ({ scale: Math.round((window as any).ergaFrames.scale() * 100) / 100, window: visualViewport!.scale }));
    expect(await look()).toEqual({ scale: 1, window: 1 });
    // Two fingers on the page, spread to 1.6 times as far apart, then pinched back out past 100% without oscillation.
    await cdp.send("Input.synthesizePinchGesture", { x: 600, y: 450, scaleFactor: 1.6, relativeSpeed: 1600, gestureSourceType: "touch" });
    // (The synthetic pinch loses a part of its spread on the way.)
    await expect.poll(async () => (await look()).scale).toBeGreaterThan(1.3);
    expect((await look()).window).toBe(1);
    await expect.poll(() => docFrame(page)!.evaluate<number>("innerWidth")).toBeLessThan(900);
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
    await expect.poll(() => shown("view")).toEqual(["left", "right", "new", "full", "edit", "agent", "documents", "me"]);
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
    expect(await shown("view")).toEqual(["left", "right", "new", "full", "edit", "agent", "documents", "me"]);
    // ?edit opens the editor as the page loads, with quick actions open and logo hidden.
    await page.goto(`${doc.address}/blog?edit`);
    await expect.poll(async () => `${await where(page)} ${await editorUp(page)}`).toBe(`${doc.path}/blog?edit true`);
    await expect.poll(() => shown("edit")).toEqual(["left", "right", "new", "full", "edit", "agent", "documents", "me"]);
    const edit = (await bars(page, "edit")).parts;
    expect(edit.brand).toBeUndefined();
    expect(edit.me, "me").toEqual(atRest.me);
    expect([edit.left.l, edit.left.t, edit.left.b]).toEqual([atRest.left.l, atRest.left.t, atRest.left.b]);
  });

  test("a reader always has Erga's bars, as an editor has; a reader and someone signed out have the buttons that apply to them in the owner's places", async () => {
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
    expect(Object.keys(reader.parts)).toEqual(["left", "right", "brand", "new", "full", "agent", "documents", "me"]);
    for (const part of ["brand", "agent", "documents", "me"] as const) expect(reader.parts[part], part).toEqual(owner[part]);
    // Signed out: the breadcrumbs are Erga › the document; the sign-in circle where the avatar is.
    const cookie = `erga_signed_out_${new URL(s.root).port}`;
    await page.context().addCookies([{ name: cookie, value: "1", url: s.root }]);
    try {
      await page.goto(doc.address);
      await expect.poll(async () => (await styled(page))?.h1).toBe("Field guide");
      const out = await bars(page, "view");
      expect(out.glass).toEqual([GLASS, GLASS]);
      expect(Object.keys(out.parts)).toEqual(["left", "right", "brand", "new", "full", "agent", "me"]);
      expect(out.parts.me).toEqual(owner.me);
      expect(out.parts.brand).toEqual(owner.brand);
      expect(
        await page.evaluate(() => [...document.querySelectorAll(".erga-crumbs > :not(.erga-sep)")].map((e) => e.textContent!.trim()))
      ).toEqual(["Erga", "Field guide"]);
    } finally {
      await page.context().clearCookies({ name: cookie });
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
