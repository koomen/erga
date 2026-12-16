// New documents from the templates: New's dialog on the documents page makes each one, and a copy of a document the
// person made a template. An admin's list of standard templates (Admin › Documents) is the dialog's top for everyone. A deck of slides steps by its buttons, the arrow keys and its list, viewing and editing; it goes full screen
// and comes back at the same step. A presentation keeps working served as it is,
// with no viewer. (The canvas template: canvas.e2e.ts. A Typst paper: typst.e2e.ts.)
//
// T1, budget 12.5 s (tests/e2e/budget.ts). The risk it covers: A template makes a broken document; a new Document is not
// empty with the caret in its title, or has another look on a plain server; a deck does not step or leaves full screen
// in a bad state; an image dropped on a deck lands away from the pointer, or covers the text; a presentation does not
// run on a plain server; New does not show the standard templates as the admins' list has them, or a document joins
// them without the question; the page tree's From a template… adds no template's page to a document; New jumps as
// they load. (11 s until 2026-12-15: its slow open adds 1.4 s.)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { F, openEditor, type Editor } from "../helpers/editor";
import { ROOT } from "../helpers/env";
import { expect, journey, servers, settle, test, type Page } from "../helpers/fixtures";
import { hold } from "../helpers/hold";
import { pointerOnPage, pressOn } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import {
  atStep,
  bar,
  clickAway,
  clickOn,
  clickTextEnd,
  controlAt,
  controlShown,
  editorReady,
  escape,
  exportPdfCheck,
  fills,
  focusOn,
  full,
  fullBar,
  inPage,
  openTab,
  rawKey,
  scrollToStep,
  servedAsItIs,
  slowFirstOpen,
} from "./templates";

const s = await servers.main();

journey("a new document from the picker", () => {
  let page: Page;
  /** The requests of the journey's tab to Google's fonts. */
  const askedGoogle: string[] = [];
  // The picker's root: the page's own document, or the homepage's controls' shadow root when it is served directly.
  const ROOT_OF = `(document.querySelector("erga-controls")?.shadowRoot ?? document)`;
  const ROWS = ["Document", "Slides", "Canvas Slides", "Canvas", "Design Board", "Animation", "3D Scene", "Site", "Spreadsheet", "Typst"];
  /**
   * New's dialog: whether it is open over the page, the standard templates, the person's own under the line (each its
   * name and its line), whether the line shows, how many are in a row, and whether any has an icon.
   */
  const picker = () =>
    page.evaluate(() => {
      const dialog = document.querySelector("#erga-new-dialog");
      const shown = (selector: string) => [...(dialog?.querySelectorAll(selector) ?? [])].filter((e) => e.getClientRects().length);
      const all = shown("a");
      return {
        open: !!dialog?.matches(":modal"),
        standard: shown("#erga-new-dialog > .erga-new-grid a b").map((b) => b.textContent!.trim()),
        own: shown(".erga-new-own a").map((a) => [...a.children].map((c) => c.textContent!.trim())),
        line: shown(".erga-new-own hr").length == 1,
        inRow: all.filter((a) => a.getBoundingClientRect().top == all[0].getBoundingClientRect().top).length,
        icons: all.some((a) => !!a.querySelector("svg")),
      };
    });
  /**
   * Presses the first element that matches `selector` (in the picker's root). Was a failure on GitHub's machine, 2 runs
   * of 3: signed out, the tab ended on /documents, signed in again, and the picker never opened. A click at a place
   * read a call before lands beside the homepage's + while its bar is on its way (the button there goes to
   * /documents). pressOn counts a press only on the element.
   */
  async function clickIn(selector: string) {
    await pressOn(page, selector);
    // A click that leaves the page has nothing to settle.
    await settle(page).catch(() => {});
  }
  /** Every option in Erga's typeface (Inter under Erga's own name for it; loaded, not a fallback), 14px, 600. */
  async function sameTypeface() {
    await expect
      .poll(() =>
        page.evaluate(() =>
          document.fonts
            .load('600 14px "Erga Inter"')
            .then((f) => f.some((x) => x.family.replace(/["']/g, "") == "Erga Inter" && x.status == "loaded"))
        )
      )
      .toBe(true);
    const t = (await page.evaluate(`(() => {
      const els = [...document.querySelectorAll("#erga-new-dialog a b")];
      const font = (e) => { const c = getComputedStyle(e); return c.fontFamily + " " + c.fontSize + " " + c.fontWeight + " " + c.fontStyle; };
      return { fonts: [...new Set(els.map(font))], family: els.length ? getComputedStyle(els[0]).fontFamily : "" };
    })()`)) as { fonts: string[]; family: string };
    expect(t.fonts.length).toBe(1);
    expect(t.family).toMatch(/^"?Erga Inter"?,/);
    expect(t.fonts[0]).toMatch(/ 14px 600 normal$/);
  }
  /** The new document's page, as the server has it; and a template's page. */
  const fileOf = async (address: string) => (await fetch(`${s.root}/d/${await idOf(address)}/doc/index.html`)).text();
  const template = (name: string) => readFileSync(join(ROOT, "templates", name, "index.html"), "utf8");
  /** The tab is in the editor of a document other than `from`: its address. */
  const inNewEditor = async (from: string) => {
    await expect.poll(() => new URL(page.url()).search).toBe("?edit");
    await expect.poll(() => new URL(page.url()).pathname).not.toBe(from);
    return s.root + new URL(page.url()).pathname;
  };

  test("Documents' New opens a dialog over the page: the templates two in a row, without icons; Escape or a click outside closes it, and the arrow keys move in it; a document made a template is under a line, with its description, one in a row on a phone; an admin takes a built-in template off the standard list and puts it back, and adds the document after the question: the dialog shows the list; a click on the document opens a copy in the editor", async ({
    tab,
  }) => {
    page = tab.page;
    page.on("request", (r) => {
      if (/fonts\.(googleapis|gstatic)\.com/.test(r.url())) askedGoogle.push(r.url());
    });
    // The person has no template of their own, and the standard list is the built-in one: another journey's on this
    // server are taken off.
    const builtIn = async () => {
      for (const d of (await runTool(s.root, "list_documents", { templates: true, limit: 1000 })).result.documents.filter(
        (d: { builtIn?: true }) => !d.builtIn
      ))
        await runTool(s.root, "template_document", { document: d.id, ...(d.standard ? { standard: false } : { make_template: false }) });
      await runTool(s.root, "set_setting", { key: "templates_off", reset: true });
    };
    await builtIn();
    await openTab(tab, `${s.root}/documents`);
    // An earlier open's answer comes last, as on a busy machine: it never clears the next open's error (below).
    await page.evaluate(() => {
      const w = window as unknown as { late?: () => Promise<void> };
      const send = window.fetch;
      let first = true;
      window.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
        if (!first || !String(input instanceof Request ? input.url : input).includes("/api/tools/list_documents"))
          return send.call(window, input, init);
        first = false;
        const answer = send.call(window, input, init);
        return new Promise<Response>((done) => (w.late = async () => done(await answer)));
      }, send);
    });
    await clickIn("header .erga-new-btn");
    const standard = { open: true, standard: ROWS, inRow: 2, icons: false };
    // With no template of their own: no line, and nothing under the standard ones.
    await expect.poll(picker).toEqual({ ...standard, own: [], line: false });
    await sameTypeface();
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await picker()).open).toBe(false);
    // The server refuses the question: the dialog says so under the line. A click outside the dialog closes it.
    const asks = await hold(page, { url: /\/api\/tools\/list_documents/ });
    await clickIn("header .erga-new-btn");
    await asks.answer(500, { ok: false, error: "The server is busy." });
    const busy = "Couldn't read your templates: The server is busy.";
    await expect.poll(() => page.locator(".erga-new-own .hint").textContent()).toBe(busy);
    await page.evaluate(() => (window as unknown as { late: () => Promise<void> }).late());
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(await page.locator(".erga-new-own .hint").textContent(), "an earlier open's late answer").toBe(busy);
    await asks.end();
    await page.mouse.click(5, 5);
    await expect.poll(async () => (await picker()).open).toBe(false);
    // A project that the person made a template (the box in Document settings: page-model.e2e.ts), with a description.
    const mine = (
      await runTool<{ id: string; address: string }>(s.root, "create_document", { template: "project", title: "Weekly update" })
    ).result!;
    await runTool(s.root, "set_head", { document: mine.id, description: "Wins, numbers and asks." });
    await runTool(s.root, "template_document", { document: mine.id, make_template: true });
    // Site (project) template exports its subpage as PDF via export_document -> /export.pdf. (Its name and its page's
    // place: tests/unit/server/export-pdf.test.ts.)
    const aboutPdf = await exportPdfCheck(s, mine.id, "about");
    expect([aboutPdf.status, aboutPdf.filename, aboutPdf.header, aboutPdf.eof]).toEqual([200, "weekly-update-about.pdf", "%PDF-", true]);
    expect(aboutPdf.pages).toBeGreaterThanOrEqual(1);
    // New jumped as their own came (Pete, Dec 15).
    const first = await slowFirstOpen(tab, `${s.root}/documents`);
    expect(first).toMatchObject({ frames: true, shimmer: true, steady: true, up: false });
    await page.keyboard.press("Escape");
    await clickIn("header .erga-new-btn");
    await expect.poll(picker).toEqual({ ...standard, own: [["Weekly update", "Wins, numbers and asks."]], line: true });
    // The arrow keys move in it: → to the next, ↓ to the one under it, ← and ↑ back.
    const focused = () => page.evaluate(() => document.activeElement?.querySelector("b")?.textContent ?? null);
    expect(await focused()).toBe(ROWS[0]);
    for (const [key, at] of [
      ["ArrowRight", 1],
      ["ArrowDown", 3],
      ["ArrowLeft", 2],
      ["ArrowUp", 0],
    ] as const) {
      await page.keyboard.press(key);
      expect(await focused()).toBe(ROWS[at]);
    }
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: size.height });
    await expect.poll(async () => (await picker()).inRow).toBe(1);
    await page.setViewportSize(size);
    // The standard templates, on the admins' Documents page: what the dialog's top shows everyone, in its order.
    await openTab(tab, `${s.root}/admin/documents`);
    const rows = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("li.templates tr")].map((tr) =>
          [...tr.querySelectorAll("b, a, span, td.state")].map((e) => e.textContent).join("|")
        )
      );
    const press = (selector: string) => pressOn(page, `li.templates ${selector}`);
    const added = () => page.evaluate(() => !!document.querySelector("dialog.add-template:modal"));
    const all = await rows();
    expect(all.map((r) => r.split("|")[0])).toEqual(ROWS);
    expect([all[0], all.at(-1)]).toEqual(["Document|A blank page.|Stays", "Typst|A typeset paper with math, written in Typst.|Remove"]);
    try {
      // Remove takes Typst off. Add template offers it again, with the documents the admin may share.
      await press('tr[data-template="typst"] .remove');
      await expect.poll(rows).toEqual(all.slice(0, -1));
      await press(".add");
      const offered = await page.evaluate(() =>
        [...document.querySelectorAll("dialog.add-template .choices button")].map((b) =>
          [...b.children].map((c) => c.textContent).join("|")
        )
      );
      expect(offered[0]).toBe("Typst|A typeset paper with math, written in Typst.");
      expect(offered).toContain("Weekly update|yours");
      expect(await page.locator("dialog.add-template .which").innerText()).toBe("Only documents you may share are listed.");
      // A document: the question first, and Cancel adds nothing.
      await press(`.choices [data-doc="${mine.id}"]`);
      expect(await page.locator("dialog.add-template").innerText()).toBe(
        "Add template\n\nEveryone on this server will be able to copy “Weekly update”, now and after later edits.\n\nCancel\nAdd for everyone"
      );
      await press("dialog .cancel");
      expect(await added()).toBe(false);
      // The built-in one comes back at its place.
      await press(".add");
      await press('.choices [data-template="typst"]');
      await expect.poll(rows).toEqual(all);
      await press('tr[data-template="typst"] .remove');
      await expect.poll(rows).toEqual(all.slice(0, -1));
      // "Add for everyone" adds the document. The server refuses it once: the dialog says so, and stays.
      await press(".add");
      await press(`.choices [data-doc="${mine.id}"]`);
      const adds = await hold(page, { url: /\/api\/tools\/template_document/ });
      await press("dialog .primary");
      await adds.answer(500, { ok: false, error: "The server is busy." });
      await expect
        .poll(() => page.locator("dialog.add-template .hint").textContent())
        .toBe("Couldn't change the list: The server is busy.");
      await adds.end();
      await press("dialog .primary");
      const withDoc = [...all.slice(0, -1), "Weekly update|Wins, numbers and asks. By you.|Remove"];
      await expect.poll(rows).toEqual(withDoc);
      // Remove takes a document off as well; added again, it is back.
      await press(`tr[data-doc="${mine.id}"] .remove`);
      await expect.poll(rows).toEqual(all.slice(0, -1));
      await press(".add");
      await press(`.choices [data-doc="${mine.id}"]`);
      await press("dialog .primary");
      await expect.poll(rows).toEqual(withDoc);
      // New's dialog shows the list to everyone: without Typst, the document after the built-in ones, with whose it is.
      // It shows once: no longer under a line.
      await openTab(tab, `${s.root}/documents`);
      await clickIn("header .erga-new-btn");
      const listed = { ...standard, standard: [...ROWS.slice(0, -1), "Weekly update"], own: [], line: false };
      await expect.poll(picker).toEqual(listed);
      // (Opened again, it shows each once.)
      await page.keyboard.press("Escape");
      await clickIn("header .erga-new-btn");
      await expect.poll(picker).toEqual(listed);
      expect(await page.locator(`#erga-new-dialog a[data-from="${mine.id}"] span`).textContent()).toBe("Wins, numbers and asks. By you.");
    } finally {
      await builtIn();
    }
    // (Not clickIn: the page leaves at once, before its settle.)
    await page.click(`#erga-new-dialog a[data-from="${mine.id}"]`);
    // The copy is the template as it is now, its description too.
    const copy = await fileOf(await inNewEditor("/documents"));
    expect(copy).toBe(await fileOf(s.root + mine.address));
    expect(copy).toContain("Wins, numbers and asks.");
  });

  test("Documents' New, in one typeface, Document makes a blank document and opens it in the editor; the page tree's From a template… adds a Design Board page to it", async ({
    tab,
  }) => {
    await editorReady(page);
    // The template's typefaces come from Erga itself: the new document asks Google for nothing.
    const typefaces = () =>
      inPage<string[]>(
        page,
        `document.fonts.ready.then(() => [...document.fonts].filter((f) => f.status == "loaded").map((f) => f.family.replace(/["']/g, "")))`
      );
    await expect.poll(typefaces).toContain("Literata");
    expect(await typefaces()).toContain("Instrument Sans");
    expect(askedGoogle).toEqual([]);
    // Erga's controls on the page have Erga's typeface there, under its own name: never the page's Inter.
    expect(await inPage<boolean>(page, `[...document.fonts].some((f) => f.family.replace(/["']/g, "") == "Erga Inter")`)).toBe(true);
    // The page links them itself (/erga/erga.css): Erga puts no typeface in a page, and every file is from the page's own origin.
    expect(
      await inPage<number>(
        page,
        `[...document.querySelectorAll("style[data-erga]")].filter((e) => e.textContent.includes("@font-face")).length`
      )
    ).toBe(0);
    expect(
      await inPage<string[]>(
        page,
        `performance.getEntriesByType("resource").map((e) => e.name).filter((n) => /\\.woff2$/.test(n) && !n.startsWith(location.origin + "/"))`
      )
    ).toEqual([]);
    // A page without steps has no step controls. (The viewer's bar has no +: tests/e2e/viewer/reader.e2e.ts.)
    expect((await bar(page)).shown).toBe(false);
    await openTab(tab, `${s.root}/documents`);
    await clickIn("header .erga-new-btn");
    expect(await picker()).toMatchObject({ open: true, standard: ROWS });
    await sameTypeface();
    await clickIn('#erga-new-dialog a[data-template="page"]');
    const made = await inNewEditor("/documents");
    expect(await fileOf(made)).toBe(template("doc"));
    // The server reads the templates' files from its static files (templates.json); it never serves that file.
    for (const ask of [fetch(`${s.root}/templates.json`), page.request.get(`${s.root}/templates.json`)])
      expect(await (await ask).text()).not.toContain('"index.html"');
    await editorReady(page);
    // The Document is empty. It says so in grey to the person who edits, in its title and in its first line, with
    // the typefaces of Erga's look (/erga/erga.css), which are shared parts on the page's own origin.
    const hint = (selector: string) => inPage<string>(page, `getComputedStyle(document.querySelector("${selector}"), "::before").content`);
    await expect.poll(() => hint("main > h1")).toBe('"Untitled"');
    expect(await hint("main > p")).toBe('"Start writing, or ask the agent"');
    await expect
      .poll(() =>
        inPage<string[]>(
          page,
          `performance.getEntriesByType("resource").map((e) => new URL(e.name).pathname).filter((n) => /(instrument-sans|literata)[^/]*\\.woff2$/.test(n)).sort()`
        )
      )
      .toEqual(["/erga/fonts/instrument-sans.woff2", "/erga/fonts/literata.woff2"]);
    // A double or triple click on the grey "Untitled" is a click there: the caret at the title's start, nothing
    // selected, and the keys go there. (Was a bug: a double click lost the caret.)
    const caret = () =>
      inPage<string>(
        page,
        `(() => { const s = getSelection(), n = s.focusNode, e = n && (n.nodeType == 1 ? n : n.parentElement); return document.hasFocus() + " " + s.isCollapsed + " " + e?.closest("main > *")?.localName; })()`
      );
    const title = await inPage<{ x: number; y: number }>(
      page,
      `(() => { const r = document.querySelector("main > h1").getBoundingClientRect(); return { x: r.left + 30, y: r.top + r.height / 2 }; })()`
    );
    for (const count of [2, 3]) {
      await clickAway(page, title.x, title.y, count);
      await expect.poll(caret).toBe("true true h1");
    }
    // The caret is in the title: the keys go there with no click, and Enter goes on to the first line. In each, a
    // word that a keyboard composes (an IME, a phone's keyboard) is on the page before it is in the source: it goes
    // into that block, and the block's hint goes with its first letter. (The hint showed over the letters. Then,
    // without the hint's box, the browser composed in the block after.)
    const cdp = await page.context().newCDPSession(page);
    const composed = async (selector: string, letters: string, word: string) => {
      await cdp.send("Input.imeSetComposition", { text: letters, selectionStart: letters.length, selectionEnd: letters.length });
      await expect.poll(() => inPage<string>(page, `document.querySelector("${selector}").textContent`)).toBe(letters);
      expect(await hint(selector)).toBe("none");
      await cdp.send("Input.insertText", { text: word });
    };
    await composed("main > h1", "に", "日");
    await page.keyboard.type("Plan");
    await page.keyboard.press("Enter");
    await composed("main > p", "か", "仮");
    await page.keyboard.type("First.");
    await cdp.detach();
    await expect
      .poll(async () => /<main[^]*<\/main>/.exec(await fileOf(made))?.[0])
      .toBe('<main class="erga-prose">\n  <h1>日Plan</h1>\n  <p>仮First.</p>\n</main>');
    expect([await hint("main > h1"), await hint("main > p")]).toEqual(["none", "none"]);
    // Pete typed ## Space on a page too short to scroll. The larger caret grows around the
    // same line, both in the empty heading and when the first letter arrives.
    const writingLine = () =>
      inPage<number>(
        page,
        `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const r = document.querySelector("erga-caret").getBoundingClientRect();
        resolve(r.height ? r.top + r.height / 2 : NaN);
      })))`
      );
    await page.keyboard.press("Enter");
    await page.keyboard.press("#");
    await page.keyboard.press("#");
    const before = await writingLine();
    for (const [key, tag] of [
      ["Space", "h2"],
      ["ControlOrMeta+z", "p"],
      ["ControlOrMeta+Shift+z", "h2"],
      ["A", "h2"],
    ]) {
      await page.keyboard.press(key);
      expect(await caret()).toBe("true true " + tag);
      expect(Math.abs((await writingLine()) - before)).toBeLessThanOrEqual(1);
    }
    await page.keyboard.press("Enter");
    // A long line in a code block: the block scrolls to the caret by itself, and the page stays as wide as the window.
    // (The caret went out of sight, and its mark made the page wider.)
    await page.keyboard.type("/code");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("x".repeat(200));
    await expect
      .poll(() =>
        inPage<boolean[]>(
          page,
          `(() => { const pre = document.querySelector("pre"), b = pre?.getBoundingClientRect(), c = document.querySelector("erga-caret")?.getBoundingClientRect(); return [pre?.scrollLeft > 0, !!c && c.width > 0 && c.left > b.left && c.right < b.right, document.documentElement.scrollWidth <= innerWidth]; })()`
        )
      )
      .toEqual([true, true, true]);
    // Once we leave it, the heading settles back into the template's own spacing.
    await expect.poll(() => inPage<string>(page, 'getComputedStyle(document.querySelector("main > h2")).translate')).toBe("none");
    // Code blocks and inline code in a Document have distinct surfaces, reset inner <code>, and scroll without page blowout.
    const code = await inPage<{
      preSurface: boolean;
      preRadius: string;
      preOverflowX: string;
      preCodeReset: boolean;
      inlineSurface: boolean;
      inlineRadius: string;
      scrollsInPre: boolean;
      noPageOverflow: boolean;
    }>(
      page,
      `(() => {
        const sec = document.querySelector("main");
        const p = document.createElement("p");
        p.innerHTML = 'Inline <code>npm test</code> check.';
        const pre = document.createElement("pre");
        const pc = document.createElement("code");
        pc.textContent = "x".repeat(240);
        pre.append(pc);
        sec.append(p, pre);
        const bodyBg = getComputedStyle(document.body).backgroundColor;
        const preS = getComputedStyle(pre), pcS = getComputedStyle(pc), inS = getComputedStyle(p.querySelector("code"));
        const res = {
          preSurface: preS.backgroundColor != bodyBg && preS.backgroundColor != "rgba(0, 0, 0, 0)",
          preRadius: preS.borderTopLeftRadius,
          preOverflowX: preS.overflowX,
          preCodeReset: pcS.backgroundColor == "rgba(0, 0, 0, 0)" && pcS.paddingLeft == "0px",
          inlineSurface: inS.backgroundColor != bodyBg && inS.backgroundColor != "rgba(0, 0, 0, 0)",
          inlineRadius: inS.borderTopLeftRadius,
          scrollsInPre: pre.scrollWidth > pre.clientWidth,
          noPageOverflow: document.documentElement.scrollWidth <= innerWidth,
        };
        p.remove(); pre.remove();
        return res;
      })()`
    );
    expect(code).toEqual({
      preSurface: true,
      preRadius: "10px",
      preOverflowX: "auto",
      preCodeReset: true,
      inlineSurface: true,
      inlineRadius: "5px",
      scrollsInPre: true,
      noPageOverflow: true,
    });
    // Document template resets system dark mode in print media. (Its PDF export is the one export of every template:
    // tests/unit/server/export-pdf.test.ts, and the slides', board's, talk's and spreadsheet's journeys check it.)
    const docId = await idOf(page.url().split("?")[0]);
    await page.emulateMedia({ media: "print", colorScheme: "dark" });
    const printColors = await inPage<{ bg: string; color: string; accent: string }>(
      page,
      `(() => { const s = getComputedStyle(document.body); return { bg: s.backgroundColor, color: s.color, accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() }; })()`
    );
    await page.emulateMedia({ media: "screen", colorScheme: "light" });
    expect(printColors).toEqual({ bg: "rgb(255, 255, 255)", color: "rgb(27, 35, 48)", accent: "#1f5f8b" });
    // In the same editor, the page tree's New page offers From a template…: by the keys, a Design Board page in this
    // document, its page API beside it. (Its own test opened a document of its own: 0.7 s more.)
    await page.evaluate(`document.getElementById("doc-title").click()`);
    await pressOn(page, ".et-foot .et-add:first-child");
    await page.keyboard.type("Board");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.locator('.et-menu [role="menuitem"]', { hasText: "Design Board" }).click();
    await expect.poll(() => page.locator(".et-from").textContent()).toMatch(/Design Board/);
    await page.keyboard.press("Enter");
    const ls = async () => (await runTool<{ entries: { path: string }[] }>(s.root, "ls", { document: docId })).result!.entries;
    await expect.poll(async () => (await ls()).map((e) => e.path).sort()).toEqual(["api.js", "board.html", "index.html"]);
  });

  test("a page that links Erga's shared parts gets them at /erga/, with no host", async ({ tab }) => {
    // A paper: Erga's look, its controls, and a source file of its own (as the Typst template has).
    const made = await runTool<{ id: string; address: string }>(s.root, "create_document", {
      title: "Paper",
      files: {
        "main.typ": "= Title\n",
        "index.html": `<!doctype html><html><head><meta charset="utf-8"><title>Paper</title><link rel="stylesheet" href="/erga/erga.css"><script type="module">import * as controls from "/erga/controls.js"; window.shared = Object.keys(controls);</script></head><body><h1 style="font-family: var(--display)">Paper</h1><main data-erga-noedit></main></body></html>`,
      },
    });
    expect(made.ok).toBe(true);
    await openTab(tab, `${s.root}${made.result!.address}?edit`);
    await editorReady(page);
    // The look and the controls are on the page, from the page's own origin: the stylesheet's tokens, the module's exports.
    await expect.poll(() => inPage<string[]>(page, "window.shared")).toContain("keyRow");
    expect(await inPage<string>(page, `getComputedStyle(document.documentElement).getPropertyValue("--erga-caret").trim()`)).toBe(
      "#3b7cf0"
    );
    // A typeface loads for the text that uses it. Its address sends the browser on to its exact build, named by its
    // content's hash and kept for a year.
    await expect
      .poll(() =>
        inPage<boolean>(
          page,
          `document.fonts.ready.then(() => [...document.fonts].some((f) => f.family.replace(/["']/g, "") == "Instrument Sans" && f.status == "loaded"))`
        )
      )
      .toBe(true);
    const sent = await fetch(`${s.root}/erga/fonts/instrument-sans.woff2`, { redirect: "manual" });
    expect([sent.status, sent.headers.get("location")?.replace(/[0-9a-f]{64}/, "<sha-256>")]).toEqual([
      302,
      "/_erga/shared/<sha-256>/instrument-sans.woff2",
    ]);
    // (In the page, Erga's offline worker may answer: it gives the same file at the address asked.)
    expect(
      await inPage<unknown[]>(page, `fetch("/erga/fonts/instrument-sans.woff2").then((r) => [r.status, r.headers.get("cache-control")])`)
    ).toEqual([200, "public, max-age=31536000, immutable"]);
    // (The source file as live text: the Typst template's journey, typst.e2e.ts.)
    expect(await inPage<unknown>(page, `ergaEditor.file("none.typ")`)).toBeNull();
    // A page that shows a row of keys of its own over a phone's keyboard says so: Erga's round agent button, which
    // is in that corner, steps aside for that time, and is back with the pencil off (the page is not heard then).
    const circle = () => page.evaluate(`getComputedStyle(document.querySelector(".agent")).visibility`);
    for (const on of [true, false, true]) {
      await inPage(page, `ergaEditor.keys(${on})`);
      await expect.poll(circle).toBe(on ? "hidden" : "visible");
    }
    await pressOn(page, "#btn-edit");
    await expect.poll(circle).toBe("visible");
  });

  test("signed out, the homepage's bar has Clone and no +, and Clone goes to sign-in first", async ({ tab }) => {
    const out = (await fetch(`${s.root}/auth/logout`, { method: "POST", headers: { Origin: s.root }, redirect: "manual" })).headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    await page.goto(`${s.root}/auth/logout`);
    await page.waitForURL(`${s.root}/`);
    await openTab(tab, `${s.root}/`);
    await expect
      .poll(() => page.evaluate(`!!${ROOT_OF}.querySelector(".erga-view-buttons .erga-clone-button")`) as Promise<boolean>)
      .toBe(true);
    expect((await page.evaluate(`!!${ROOT_OF}.querySelector(".erga-new-btn, #erga-new-dialog")`)) as boolean).toBe(false);
    const href = (await page.evaluate(`${ROOT_OF}.querySelector(".erga-clone-button").getAttribute("href")`)) as string;
    expect(href).toMatch(/^\/new\?from=/);
    const r = await fetch(s.root + href, { redirect: "manual", headers: { Cookie: out } });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(`/auth/sign-in?next=${encodeURIComponent(href)}`);
  });
});

journey("a page with steps: its controls, viewing and editing, and full screen", () => {
  let page: Page;
  /** Clicks the bar's way out of full screen, with the mouse. */
  async function exit() {
    const at = await controlAt(page, ".exit");
    await pointerOnPage(page, at.x, at.y);
    await page.mouse.click(at.x, at.y);
  }
  /** The pointer moves over the page. */
  async function movePointer() {
    await page.mouse.move(300, 300);
    await page.mouse.move(320, 310);
  }

  test("viewing: 1 / 4 with back off; forward, → in the page and ← on the controls go to a step; the page going by itself shows; forward is off at the last", async ({
    tab,
  }) => {
    page = tab.page;
    const { address } = await s.fixture("steps");
    await openTab(tab, address);
    await expect.poll(async () => (await bar(page)).shown).toBe(true);
    const b = await bar(page);
    expect([b.at, b.back, b.next]).toEqual(["1 / 4", true, false]);
    await clickOn(page, ".next");
    await atStep(page, 1, 4);
    // A click in the page, away from its text, then → there.
    await clickAway(page, 30, 30);
    await page.keyboard.press("ArrowRight");
    await atStep(page, 2, 4);
    await focusOn(page, ".back");
    await page.keyboard.press("ArrowLeft");
    await atStep(page, 1, 4);
    await inPage(page, "ergaSteps.go(3), true");
    await atStep(page, 3, 4);
    expect((await bar(page)).next).toBe(true);
  });

  test("viewing: the button makes the page full screen; the arrows step it; the controls show, go while the pointer is still, and come back; Escape leaves at the same step", async () => {
    // Outside full screen, no way out on the controls.
    expect(await controlShown(page, ".exit")).toBe(false);
    const button = page.locator(".erga-view-buttons .erga-full-button");
    await expect.poll(() => button.isVisible()).toBe(true);
    await pressOn(page, ".erga-view-buttons .erga-full-button");
    await expect.poll(() => full(page)).toBe("page");
    expect(await fills(page)).toBe(true);
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await atStep(page, 1, 4);
    expect((await fullBar(page)).over).toBe(true);
    // The pointer still: the controls go (2 s after it stops, by the page's timescale: here a tenth); it moves over the
    // page: they come back.
    await inPage(page, `(window.__ergaTimescale = 0.1, true)`);
    await movePointer();
    await expect.poll(async () => (await fullBar(page)).still).toBe(true);
    await inPage(page, `(delete window.__ergaTimescale, true)`);
    await movePointer();
    await expect.poll(async () => (await fullBar(page)).still).toBe(false);
    await escape(page);
    await expect.poll(() => full(page)).toBe("");
    await atStep(page, 1, 4);
    await expect.poll(() => fills(page)).toBe(false);
    expect(await fullBar(page)).toEqual({ over: true, still: false });
    expect(await button.isVisible()).toBe(true);
  });

  test("editing: forward and → outside the text go to a step; ← in the heading's text stays; an edit gives the list a new label and new pictures", async () => {
    await pressOn(page, ".erga-edit-button");
    await editorReady(page);
    await expect.poll(async () => (await bar(page)).shown && (await inPage<number>(page, "ergaSteps.current()")) == 1).toBe(true);
    // The editor's notes (a confirmation, the alerts) sit over the steps bar, not on it.
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector(".notes")!).bottom)).toBe("58px");
    // The list open first: a click on its toggle later would take the caret out of the page.
    await clickOn(page, ".toggle");
    await expect.poll(async () => (await bar(page)).open).toBe(true);
    await clickOn(page, ".next");
    await atStep(page, 2, 4);
    // A click in the page puts the caret in the nearest text: out of it, the page has the keys.
    await clickAway(page, 30, 30);
    await inPage(page, "document.activeElement.blur(), getSelection().removeAllRanges(), true");
    await rawKey(page, "ArrowRight");
    await atStep(page, 3, 4);
    // Into the heading's text: the arrows move the caret there.
    await clickTextEnd(page, "h1", 4);
    const caret = () => inPage<number>(page, "getSelection().anchorOffset");
    const before = await caret();
    await rawKey(page, "ArrowLeft");
    await expect.poll(caret).toBe(before - 1);
    expect(await inPage<number>(page, "ergaSteps.current()")).toBe(3);
    expect((await bar(page)).at).toBe("4 / 4");
    await expect
      .poll(async () => (await bar(page)).items.length == 4 && (await bar(page)).items.every((i) => i.img.startsWith("blob:")))
      .toBe(true);
    const pictures = (await bar(page)).items.map((i) => i.img);
    await page.keyboard.insertText("s");
    await expect
      .poll(async () => {
        const b = await bar(page);
        return (
          b.items[3].label.length == 15 &&
          b.items[3].label != "How to see one" &&
          b.items.every((i, k) => i.img.startsWith("blob:") && i.img != pictures[k])
        );
      })
      .toBe(true);
    await clickOn(page, ".toggle");
    await expect.poll(async () => (await bar(page)).open).toBe(false);
  });

  test("editing: in full screen the controls show over the page; the arrows step, not the caret; the way out leaves at the same step", async () => {
    await pressOn(page, "#btn-full");
    await expect.poll(() => full(page)).toBe("page");
    // The focus is off the heading's text, in the page: the editor in the page hears of full screen after the viewer.
    await expect.poll(() => inPage<boolean>(page, `!document.activeElement?.closest("[contenteditable]")`)).toBe(true);
    await page.keyboard.press("ArrowLeft");
    await atStep(page, 2, 4);
    await movePointer();
    await expect.poll(() => fullBar(page)).toEqual({ over: true, still: false });
    await exit();
    await expect.poll(() => full(page)).toBe("");
    await atStep(page, 2, 4);
    expect(await bar(page)).toMatchObject({ shown: true, open: false });
  });
});

journey("a deck whose slides build up in parts", () => {
  let page: Page;
  /** The tab's hash, the text of the slide shown, the counter, and the buttons [back off, forward off], once they agree. */
  async function at(hash: string, text: string, counter: string, off: [boolean, boolean]) {
    await expect
      .poll(async () => {
        const b = await bar(page);
        return [
          new URL(page.url()).hash,
          await inPage<string>(page, `document.querySelector(".slide.current").innerText.replace(/\\s+/g, " ").trim()`),
          b.at,
          b.back,
          b.next,
        ];
      })
      .toEqual([hash, text, counter, ...off]);
  }
  const ONE = "First slide One.",
    TWO = "First slide One. Two.",
    THREE = "First slide One. Two. Three.",
    SECOND = "Second slide No parts here.",
    RED = "Third slide Red.",
    GREEN = "Third slide Red. Green.",
    BLUE = "Third slide Red. Green. Blue.";
  const key = (k: "ArrowLeft" | "ArrowRight") => page.keyboard.press(k);

  // A slide's parts were not steps: the counter and the keys went slide by slide.
  test("viewing: each part is a step (1.1 / 3 … 3.3 / 3): → and forward, ← and back go part by part, and forward is off only at the very last part", async ({
    tab,
  }) => {
    page = tab.page;
    const { address } = await s.fixture("builds");
    await openTab(tab, address);
    await expect.poll(async () => (await bar(page)).shown).toBe(true);
    // The keys pressed in the page: a click on it, away from its text, first.
    await clickAway(page, 30, 300);
    await at("#1", ONE, "1.1 / 3", [true, false]);
    await key("ArrowRight");
    await at("#1.2", TWO, "1.2 / 3", [false, false]);
    await clickOn(page, ".next");
    await at("#1.3", THREE, "1.3 / 3", [false, false]);
    await key("ArrowRight");
    await at("#2", SECOND, "2 / 3", [false, false]);
    await clickOn(page, ".next");
    await at("#3", RED, "3.1 / 3", [false, false]);
    await key("ArrowRight");
    await at("#3.2", GREEN, "3.2 / 3", [false, false]);
    await clickOn(page, ".next");
    // The very last part: forward is off, and → stays.
    await at("#3.3", BLUE, "3.3 / 3", [false, true]);
    await key("ArrowRight");
    await settle(page);
    await at("#3.3", BLUE, "3.3 / 3", [false, true]);
    // ← and back, part by part, to the slide before with all its parts.
    await key("ArrowLeft");
    await at("#3.2", GREEN, "3.2 / 3", [false, false]);
    await clickOn(page, ".back");
    await at("#3", RED, "3.1 / 3", [false, false]);
    await key("ArrowLeft");
    await at("#2", SECOND, "2 / 3", [false, false]);
    await clickOn(page, ".back");
    await at("#1.3", THREE, "1.3 / 3", [false, false]);
  });

  test("the list shows each part with its picture, numbered by slide and part; a click on 3.2 goes there, and a reload opens at #3.2", async () => {
    await clickOn(page, ".toggle");
    // (The list asks for the pictures in sight: each in turn is scrolled to.)
    await expect
      .poll(async () => {
        const b = await bar(page);
        const k = b.items.findIndex((i) => !i.drawn);
        if (k >= 0) await scrollToStep(page, k);
        return b.open && b.items.length == 7 && k < 0;
      })
      .toBe(true);
    const b = await bar(page);
    expect(b.items.map((i) => i.n)).toEqual(["1.1", "1.2", "1.3", "2", "3.1", "3.2", "3.3"]);
    expect(b.items.map((i) => i.label)).toEqual([
      "First slide",
      "First slide",
      "First slide",
      "Second slide",
      "Third slide",
      "Third slide",
      "Third slide",
    ]);
    // A new slide's first step is marked.
    expect(b.items.map((i) => i.first)).toEqual([false, false, false, true, true, false, false]);
    expect(new Set(b.items.map((i) => i.img)).size).toBe(7);
    await clickOn(page, ".step", 5);
    await at("#3.2", GREEN, "3.2 / 3", [false, false]);
    expect((await bar(page)).items.map((i) => i.current)).toEqual([false, false, false, false, false, true, false]);
    await page.reload();
    await at("#3.2", GREEN, "3.2 / 3", [false, false]);
  });
});

journey("full screen in the editor, on a deck that steps by its own keys", () => {
  let ed: Editor, page: Page;

  // After full screen the text had the keys still: typing edited the page that nobody saw being edited.
  test("after full screen the text is left, as after Escape: typing edits nothing; a click on text edits again", async ({ tab }) => {
    ed = await openEditor(tab, s, "deck");
    page = tab.page;
    const before = await ed.source();
    await ed.clickEnd("h1");
    await ed.shows(`
      # First slide|

      The arrows move between slides.
    `);
    await pressOn(page, "#btn-full");
    await expect.poll(() => full(page)).toBe("page");
    await escape(page);
    await expect.poll(() => full(page)).toBe("");
    // (The editor in the page stops for full screen and starts again after it: a click before it is back edits nothing.)
    await expect.poll(() => ed.frame<boolean>("!!window.ergaFrame?.page")).toBe(true);
    expect(await ed.eval<boolean>(`document.activeElement?.id == "frame"`)).toBe(true);
    await ed.type("x");
    expect(await ed.source()).toBe(before);
    await ed.clickEnd("h1");
    await ed.type("!");
    await expect.poll(() => ed.source()).toContain("<h1>First slide!</h1>");
  });

  test("the caret in a slide's title: full screen shows the deck; the arrows step it and typing edits nothing; Escape leaves at slide 3, #3", async () => {
    const before = await ed.source();
    await ed.shows(`
      # First slide!|

      The arrows move between slides.
    `);
    await pressOn(page, "#btn-full");
    await expect.poll(() => full(page)).toBe("page");
    expect(await fills(page)).toBe(true);
    // The focus is off the text, in the page.
    await expect.poll(() => ed.frame<boolean>(`!${F}.activeElement?.closest("[contenteditable]")`)).toBe(true);
    await ed.press("ArrowRight");
    await ed.press("ArrowRight");
    await ed.shows(`
      # Third slide

      The last one.
    `);
    await ed.type("x");
    await escape(page);
    await expect.poll(() => full(page)).toBe("");
    await ed.shows(`
      # Third slide

      The last one.
    `);
    expect(await ed.eval<string>(`location.hash`)).toBe("#3");
    expect(await ed.source()).toBe(before);
    await expect.poll(() => fills(page)).toBe(false);
    // The editor as it was: its controls, and the focus in the page.
    expect(await page.locator("#btn-full").isVisible()).toBe(true);
    expect(await ed.eval<boolean>(`document.activeElement?.id == "frame"`)).toBe(true);
  });
});

journey("a presentation served as it is, with no viewer", () => {
  let page: Page;
  const SITE = "https://site.example/";
  /** The step bar (erga/steps' shadow root), as the page shows it. */
  const stepBar = () =>
    page.evaluate(() => {
      const c = document.querySelector("erga-steps")?.shadowRoot,
        b = c?.querySelector<HTMLElement>(".bar");
      return {
        shown: !!b && !b.hidden && b.getClientRects().length > 0,
        at: b?.querySelector(".at")?.textContent ?? "",
        steps: [...(c?.querySelectorAll(".step .name span") ?? [])].map((e) => e.textContent),
      };
    });
  const control = (selector: string) =>
    page.evaluate((sel) => document.querySelector("erga-steps")!.shadowRoot!.querySelector<HTMLElement>(sel)!.click(), selector);

  test("the slides template: an empty deck opens in its own editor; typed words and a new slide stay in this browser; the pencil off, → and the bar's buttons step, and the list names the slides", async ({
    tab,
  }) => {
    page = tab.page;
    await servedAsItIs(page, s, SITE);
    await page.goto(`${SITE}slides/index.html`);
    await expect.poll(async () => (await stepBar()).at).toBe("1 / 1");
    expect((await stepBar()).shown).toBe(true);
    // With no viewer the page has a pencil of its own, and an empty deck opens with it on: there is nothing to read.
    const deck = (selector: string) => page.locator(`deck-editor ${selector}`);
    await deck('.deckbar [data-act="add-slide"]').waitFor();
    await page.locator("body > .slide .box.title").click();
    await page.keyboard.type("Plan");
    await page.keyboard.press("ControlOrMeta+Shift+Enter");
    await expect.poll(async () => (await stepBar()).at).toBe("2 / 2");
    await page.keyboard.type("Why");
    expect(await page.evaluate(() => [...document.querySelectorAll("body > .slide")].map((s) => s.textContent!.trim()))).toEqual([
      "Plan",
      "Why",
    ]);
    // The pencil off: a reader's page, and the deck's editor is gone.
    await page.locator('deck-view [data-act="edit"]').click();
    await expect.poll(() => page.evaluate(() => !document.querySelector("deck-editor"))).toBe(true);
    // The reader's bar has Present, and no full screen button beside it: the deck presents itself, with its own bar
    // on stage; Escape comes back.
    const onStage = () =>
      page.evaluate(() => document.querySelector("deck-view")!.shadowRoot!.querySelector(".pres:not([hidden]) .at")?.textContent ?? null);
    await expect
      .poll(() =>
        page.evaluate(() =>
          [".present", ".enter"].map((c) => document.querySelector("erga-steps")!.shadowRoot!.querySelector(c)!.getClientRects().length > 0)
        )
      )
      .toEqual([true, false]);
    await control(".present");
    await expect.poll(onStage).toBe("2 / 2");
    await page.keyboard.press("Escape");
    await expect.poll(onStage).toBeNull();
    await page.mouse.click(5, 5);
    await rawKey(page, "ArrowLeft");
    await expect.poll(async () => (await stepBar()).at).toBe("1 / 2");
    expect(
      await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("body > .slide")].map((s) => s.getClientRects().length > 0))
    ).toEqual([true, false]);
    expect(new URL(page.url()).hash).toBe("#1");
    await control(".next");
    await expect.poll(async () => (await stepBar()).at).toBe("2 / 2");
    await control(".toggle");
    await expect.poll(async () => (await stepBar()).steps).toEqual(["Plan", "Why"]);
    // What a person changed is kept in this browser: the page loaded again shows it.
    await page.reload();
    await expect.poll(async () => (await stepBar()).at).toBe("2 / 2");
    expect(await page.evaluate(() => document.querySelector("body > .slide h1")?.textContent)).toBe("Plan");
  });

  test("the Document template: the same look, with Erga's typefaces, and no editor", async () => {
    await page.goto(`${SITE}doc/index.html`);
    const look = () =>
      page.evaluate(async () => {
        const main = document.querySelector("main")!;
        main.querySelector("h1")!.textContent = "Plan";
        main.querySelector("p")!.textContent = "First.";
        await document.fonts.ready;
        const of = (e: Element) => getComputedStyle(e);
        return {
          column: of(main).maxWidth,
          ground: of(document.body).backgroundColor,
          title: [of(main.querySelector("h1")!).fontFamily.split(",")[0], of(main.querySelector("h1")!).fontSize],
          text: [of(main.querySelector("p")!).fontFamily.split(",")[0], of(main.querySelector("p")!).fontSize],
          loaded: [...document.fonts]
            .filter((f) => f.status == "loaded")
            .map((f) => f.family.replace(/["']/g, ""))
            .sort(),
          editor: !!document.querySelector("erga-controls") || document.body.isContentEditable,
        };
      });
    await expect.poll(async () => (await look()).loaded).toEqual(["Instrument Sans", "Literata"]);
    expect(await look()).toMatchObject({
      column: "704px",
      ground: "rgb(255, 255, 255)",
      title: ['"Instrument Sans"', "36.8px"],
      text: ["Literata", "17px"],
      editor: false,
    });
    // Project template hides nav and prints white paper under system dark mode.
    await page.emulateMedia({ media: "print", colorScheme: "dark" });
    await page.goto(`${SITE}project/index.html`);
    expect(
      await page.evaluate(() => ({
        nav: getComputedStyle(document.querySelector("nav")!).display,
        bg: getComputedStyle(document.body).backgroundColor,
      }))
    ).toEqual({ nav: "none", bg: "rgb(255, 255, 255)" });
    await page.emulateMedia({ media: "screen", colorScheme: "light" });
  });
});
