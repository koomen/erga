// A reader opens a document: the page shows whole with its stylesheets, Erga's two bars sit in their places on a desktop
// and on a phone, and links stay in the viewer. The pencil goes into the editor and back on the same page. (The bars of
// a reader and of someone signed out, the grip and the crumbs: bars.e2e.ts.)
//
// V1, budget 7 s (tests/e2e/budget.ts). The risk it covers: A reader gets a blank or wrong page, links leave the
// viewer. Connect an agent copies no prompt, or its token reaches more than the document open.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { editor, F, TIMESCALE, type Editor } from "../helpers/editor";
import { expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { agentPrompt } from "../../../client/common/agent-prompt";
import { newToken } from "../helpers/new-token";
import { runTool, textOf } from "../helpers/tools";
import {
  fast,
  bars,
  docFrame,
  docShows,
  editorUp,
  follow,
  GLASS,
  inDoc,
  inWay,
  openViewer,
  opensRight,
  pageLink,
  recordSlide,
  slowSlide,
  site,
  styled,
  tabOrder,
  viewing,
  way,
  where,
  type Box,
} from "./viewer";
import { clickInPage, clickOn, pointerOnPage, pressOn } from "../helpers/press";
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
  /** The details in the head of the blog's page, as the server lists them. */
  const head = async () =>
    ((await runTool(s.root, "ls", { document: doc.id })).result.entries as { path: string; head?: object }[]).find(
      (e) => e.path == "blog/index.html"
    )?.head;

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
    expect(Object.keys(view.parts)).toEqual(["left", "right", "full", "zoom", "export", "edit", "agent", "documents", "me"]);
    // The editor's places: 6px and 8px from the sides, 8px from the top, 42px high.
    expect(view.parts.left).toMatchObject({ l: 6, t: 8, b: 50 });
    expect(view.parts.right).toMatchObject({ r: 1192, t: 8, b: 50 });
    // No +, no New menu; Clone is for someone with no pencil.
    expect(await page.locator(".erga-new-btn, #erga-new-dialog, .erga-clone-button").count()).toBe(0);
    owner = view.parts;
  });

  // Pete: "they either see the top-level document or the top-level and subpage, the way it works now"; and, of the
  // crumbs where space is limited, "that should not change on hover".
  test("on a page of the document, the breadcrumbs are the document and the page, with no logo and no Documents; they stay put on hover and Tab", async () => {
    /** The crumbs that show, or where the title moved (not `x`). */
    const trail = (x?: number) =>
      page.evaluate((x) => {
        const nav = document.querySelector(".erga-crumbs")!;
        const shows = [...nav.children].filter(
          (e) => (e as HTMLElement).offsetWidth > 1 && e.checkVisibility() && !e.matches(".erga-grip")
        );
        const at = nav.querySelector(":scope > .erga-here > span")!.getBoundingClientRect().left;
        if (x != null && at != x) return `the title moved to ${at}`;
        return shows.map((e) => (e as HTMLElement).innerText.trim()).join(" ");
      }, x);
    /** The pointer on each of `qs`, then Tab (to `qs[0]`): no change. */
    const still = async (qs: string[], want: string) => {
      const at = await page.evaluate(() => document.querySelector(".erga-here > span")!.getBoundingClientRect().left);
      for (const q of qs) {
        await page.locator(`.erga-crumbs > ${q}`).hover();
        expect(await trail(at), `the pointer on ${q}`).toBe(want);
      }
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      for (let i = 0; i < 20 && !(await page.evaluate(() => !!document.activeElement?.closest(".erga-crumbs"))); i++)
        await page.keyboard.press("Tab");
      expect(await page.evaluate((q) => document.activeElement?.matches(q), qs[0])).toBe(true);
      expect(await trail(at), "the focus in the bar").toBe(want);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    };
    const PAGE = "Field guide › Spring migration";
    await expect.poll(() => trail(), { message: "wide" }).toBe(PAGE);
    await still([".erga-here", ".erga-sub"], PAGE);
    // 990px, the agent's panel open: about 240px. (Zoom takes 46px and Export takes 36px of the bar: 900px, then 950px.)
    // (The panel's slides at ten times their speed: the crumbs are read where each ends.)
    const was = page.viewportSize()!;
    const slow = await fast(page, 10);
    const slid = (what: string) =>
      until(() => page.evaluate(() => !document.getAnimations().some((a) => a.playState == "running")), 5000, what);
    await page.setViewportSize({ width: 990, height: was.height });
    await clickOn(page, "#agent-fab");
    await slid("the bar's slide ends");
    await still([".erga-here", ".erga-sub"], PAGE);
    await clickOn(page, "#agent-close");
    await page.setViewportSize(was);
    await slid("the panel's slide out ends");
    await slow();
  });

  test("a link opens the other page in the frame: the address follows, and the viewer does not load again", async () => {
    await page.evaluate(() => {
      (window as any).__same = true;
    });
    await follow(page, "Blog");
    await expect.poll(async () => `${await where(page)} ${(await styled(page))?.h1}`).toBe(`${doc.path}/blog The blog`);
    expect(await page.evaluate(() => (window as any).__same)).toBe(true);
  });

  // A page in a folder asked for its files at the document's root first: a 404 at every render.
  test("the pencil opens the page shown in the editor, with its folder's stylesheet; settings, share to its right", async () => {
    const check = await recordSlide(page, "open");
    const slow = await slowSlide(page);
    await clickOn(page, ".erga-edit-button");
    expect(await slow.hit()).toEqual({ pointerEvents: "none", hit: "none" });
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
    for (const part of ["agent", "documents", "me"] as const) expect(edit.parts[part], part).toEqual(owner[part]);
    await check();
    await opensRight(page, edit.parts, owner);
    expect(edit.parts.right.r).toBe(owner.right.r);
    expect([edit.parts.left.t, edit.parts.left.b, edit.parts.right.t, edit.parts.right.b]).toEqual([8, 50, 8, 50]);
  });

  test("in the editor, a click on a link in the text puts the caret there; a ⌘-click opens the page in the editor, in this tab; with Shift, in a new tab, and so does a link out of the document", async () => {
    await ed.settle();
    // Plain click and Shift-click on an editable link (even with target="_blank") stay in the editor.
    await inDoc(page, `document.querySelector("p a").setAttribute("target", "_blank")`);
    await follow(page, "about us");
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
    await pageLink(page, "about us").hover();
    await page.locator("#doc-title").focus();
    await page.keyboard.down(modKey);
    await expect.poll(held).toBe(true);
    await page.keyboard.up(modKey);
    await expect.poll(held).toBe(false);
    await follow(page, "about us", { modifiers: ["Shift"] });
    expect(page.context().pages()).toHaveLength(1);
    // The pointer rests on the link: its tooltip, with the page's public address and the click that follows it.
    const tip = () => ed.controls<string>(`C.getElementById("tip").hidden ? "" : C.getElementById("tip").textContent`);
    // ⌘⇧-click follows the link in a new tab without clearing an existing selection.
    await ed.press("ControlOrMeta+a");
    const selBefore = await ed.frame<string>(`${F}.getSelection().toString()`);
    expect(selBefore.length).toBeGreaterThan(0);
    // (The page's timers at the tests' tenth while the pointer rests: the tooltip's wait is 60 ms.)
    await inDoc(page, `window.__ergaTimescale = ${TIMESCALE}`);
    await pointerOnPage(page, 5, 300);
    await pageLink(page, "about us").hover();
    await expect.poll(tip).toMatch(new RegExp(`^${new URL(doc.address).host}/.*about(⌘|Ctrl)-click to open$`));
    await inDoc(page, `delete window.__ergaTimescale`);
    expect(await opened(() => follow(page, "about us", { modifiers: ["ControlOrMeta", "Shift"] }))).toBe(`${doc.address}/about`);
    expect(await ed.frame<string>(`${F}.getSelection().toString()`)).toBe(selBefore);
    expect(await tip()).toBe("");
    // ⌘-click: the page opens in the editor, in this tab; Back returns, in the editor too.
    await follow(page, "about us", { modifiers: ["ControlOrMeta"] });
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
    for (const name of ["Docs", "Full docs"]) expect(await opened(() => follow(page, name)), name).toBe(`${s.root}/documents`);
    expect(`${await where(page)} ${await ed.textOf("h1")}`).toBe(`${doc.path}/blog?edit The blog`);
  });

  test("on a phone the pencil leaves the editor without a reload", async () => {
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 560, height: 844 });
    const check = await recordSlide(page, "close");
    await pressOn(page, "#btn-edit");
    await expect.poll(async () => `${await where(page)} ${await viewing(page)}`).toBe(`${doc.path}/blog true`);
    await check();
    await tabOrder(page, "view");
    await page.setViewportSize(size);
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

  test("Connect an agent copies the MCP prompt, or a prompt with a token for this document and the time picked; the token works", async () => {
    const origin = s.root;
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const copied = () => page.evaluate(() => navigator.clipboard.readText());
    expect(await page.getAttribute(".erga-agent-share", "data-tip")).toBe("Connect an agent");
    await clickOn(page, ".erga-agent-share");
    await pressOn(page, inWay("mcp", ".head"));
    await pressOn(page, inWay("mcp", ".copy"));
    await expect.poll(() => way(page, "mcp").locator(".copy").textContent()).toBe("Copied ✓");
    expect(await copied()).toBe(agentPrompt(new URL(doc.address).pathname, origin));
    // The token's row closes the MCP row. Its token is made at Copy, and the dialog never shows it.
    await pressOn(page, inWay("token", ".head"));
    expect(await way(page, "mcp").locator(".detail").isHidden()).toBe(true);
    await way(page, "token").locator("select").selectOption("24");
    expect(await way(page, "token").locator("pre").textContent()).toContain("Bearer <a new token> (valid 1 day)");
    await pressOn(page, inWay("token", ".copy"));
    await expect.poll(() => way(page, "token").locator(".copy").textContent()).toBe("Copied ✓");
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
    await follow(page, "About");
    await expect.poll(async () => `${await where(page)} ${(await styled(page))?.h1}`).toBe(`${doc.path}/about About us`);
    expect(await page.evaluate(() => (window as any).__same)).toBe(true);
    expect(page.context().pages()).toHaveLength(1);
    expect(await opened(() => follow(page, "A post", { modifiers: ["ControlOrMeta"] }))).toBe(`${doc.address}/blog/spring-migration`);
    expect(await opened(() => follow(page, "Blog", { button: "middle" }))).toBe(`${doc.address}/blog`);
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
    const own = await pageLink(page, "A post").evaluate((a: HTMLAnchorElement) => a.href);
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
    await pressOn(page, "#ds-page-edit");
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
    await pressOn(page, "#erga-page-head .ph-save");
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
    // The agent's expression runs in that page (path names it), and changes its heading; one that never ends stops at
    // its time limit.
    const before = await ed.source();
    const [read, stuck] = await Promise.all([
      evalInPage({
        path: "blog/index.html",
        expression: `(() => { const h = document.querySelector("h1"), r = { color: getComputedStyle(h).color, h1: h.getBoundingClientRect().height > 0 }; h.textContent = "Meddled"; return { ...r, now: document.querySelector("h1").textContent }; })()`,
      }),
      evalInPage({ expression: "new Promise(() => {})", timeout: 200 }),
    ]);
    expect([read.ok, read.text.startsWith('{"color":"rgb(180, 40, 30)","h1":true,"now":"Meddled"}')], read.text).toEqual([true, true]);
    expect(stuck.ok).toBe(false);
    expect(stuck.text).toMatch(/didn't finish within 200 ms/);
    // It changes nothing: not the document, and not the page that the person has open.
    await ed.settle();
    expect(await ed.source()).toBe(before);
    await expect.poll(() => ed.disk()).toBe(before);
    expect(await ed.textOf("h1")).toBe("The blog");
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

journey("a document's worker that doesn't register", () => {
  // Release-check, 2026-12-15: the pages origin's /erga-sw.js got no answer, and the frame's loader waited for its
  // worker for good: the frame stayed blank. Here the frame's first register never answers.
  test("the frame's first register of its worker never answers: the frame loads again, and the page shows", async ({ tab }) => {
    await tab.page.addInitScript(() => {
      if (window.top == window) (window as any).__ergaTimescale = 0.1;
      else if (!sessionStorage.getItem("test:hung")) {
        sessionStorage.setItem("test:hung", "1");
        navigator.serviceWorker.register = () => new Promise(() => {});
      }
    });
    const { address } = await s.fixture("tall-block");
    await openViewer(tab.page, address);
    await docShows(tab.page, "A page like the homepage");
  });
});

journey("a document's worker that doesn't install in time", () => {
  // Release-check, 2026-12-15: a worker whose install took 4.03 s. The loader gave up at 4 s and said "The service
  // worker failed to activate" for good. Here the frame's first worker stays installing. (The window's own wait for
  // the frame, READY_MS, is a person's: the loader's ends first, as it did there.)
  test("the frame's first worker never activates: the frame loads again, and the page shows", async ({ tab }) => {
    await tab.page.addInitScript(() => {
      if (window.top == window || sessionStorage.getItem("test:installing")) return;
      sessionStorage.setItem("test:installing", "1");
      (window as any).__ergaTimescale = 0.1;
      const installing = { installing: { state: "installing" }, waiting: null, active: null };
      navigator.serviceWorker.register = () => Promise.resolve(installing as unknown as ServiceWorkerRegistration);
    });
    const { address } = await s.fixture("tall-block");
    await openViewer(tab.page, address);
    await docShows(tab.page, "A page like the homepage");
  });
});
