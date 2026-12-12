// The Typst template: a paper that Typst typesets in the browser from the file beside its page (main.typ). In the
// editor a key in a block is an edit of that file, an agent's edit shows at once, and the PDF is a download. A reader
// gets the typeset paper. And the same page runs on a plain server, with a pencil of its own.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, openCard } from "../documents/tree-rows";
import { ROOT } from "../helpers/env";
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { clickInPage } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import { editorReady, ergaScripts, inPage, newDoc, openTab, servedAsItIs } from "./templates";

const s = await servers.main();

journey("the Typst template: a paper that Typst typesets in the browser", () => {
  let page: Page;
  let address = "";
  /** Evaluates in the paper's own root, `r` (templates/shared/typeset.js: a shadow root on the page's element). */
  const paper = <T>(expr: string) =>
    inPage<T>(page, `(() => { const r = document.querySelector("[data-typeset]")?.shadowRoot; return r ? (${expr}) : null; })()`);
  /** The page is typeset: the engine's picture is there, not the plain text that shows while the engine loads. */
  const typeset = () =>
    expect
      .poll(() => paper<boolean>(`!!r.querySelector(".master svg") && !r.querySelector(".paper.plain")`), { timeout: 20_000 })
      .toBe(true);
  /** Clicks one of the paper's elements (the locator reaches into its shadow root). */
  const click = (selector: string, n = 0) => clickInPage(page, page.frameLocator("#frame").locator(`[data-typeset] ${selector}`).nth(n));
  const bar = () => paper<string>(`r.querySelector(".bar").textContent`);

  test("/new?template=typst makes a paper; in the editor a key in a block is an edit of main.typ, an agent's edit shows, Source has the file, and PDF is a download", async ({
    tab,
  }) => {
    page = tab.page;
    const made = await newDoc(s, "typst");
    address = made.address;
    const id = await idOf(address);
    const file = async () => (await fetch(`${s.root}/d/${id}/doc/main.typ`)).text();
    expect(await file()).toBe(readFileSync(join(ROOT, "templates/typst/main.typ"), "utf8"));
    await openTab(tab, `${address}?edit`, { width: 1100, height: 800 });
    await editorReady(page);
    // The page has an editor of its own, and says so (ergaEditor.register): Erga loads room sync, never its text editor.
    expect(await ergaScripts(page)).toEqual({ room: true, text: false, inline: 1 });
    await typeset();
    // Erga's pencil is the paper's: its bar has the three modes and the PDF, and no pencil of its own.
    await expect.poll(bar).toBe("Line by lineSourceSide by sidePDF");
    // The first block is the paper's title. Its file, the directory, the crumb and the tab all follow the edit.
    const name = async () => (await runTool(s.root, "ls", { document: id })).result.title;
    const titles = () => Promise.all([name(), page.locator("#doc-title-text").textContent(), page.title()]);
    await click(".blk");
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText("= Draft");
    await expect.poll(file).toContain("= Draft");
    await expect.poll(titles).toEqual(["Draft", "Draft", "Draft"]);
    // A click on a block opens its source under it. A key there is an edit of the file itself, and a bracket or a
    // dollar sign comes with its other half.
    await click(".blk", 1);
    await expect.poll(() => paper<string>(`r.querySelector(".strip .ta")?.value ?? ""`)).toMatch(/^Write in Typst here/);
    await page.keyboard.type(" Now $x^2");
    await expect.poll(file).toContain("a new section. Now $x^2$\n");
    // The page is typeset again from the new text: the block's part of the picture is the page's newest.
    await expect.poll(() => paper<boolean>(`r.querySelector(".master svg").textContent.includes("Now")`)).toBe(true);
    // An agent's edit of the file shows in the open paper, with no reload.
    expect((await runTool(s.root, "edit", { document: id, path: "main.typ", edits: [{ oldText: "Draft", newText: "Thesis" }] })).ok).toBe(
      true
    );
    await expect.poll(() => paper<string>(`r.querySelector(".blk .plainb").textContent`)).toBe("= Thesis");
    // Source: the whole file as text.
    await click('.erga-choice[data-id="source"]');
    await expect.poll(() => paper<string>(`r.querySelector(".panes").dataset.mode`)).toBe("source");
    expect(await paper<string>(`r.querySelector(".code.full .ta").value`)).toBe(await file());
    // A breadcrumb name overrides the source without rewriting it. Clearing it follows the paper again.
    const rename = async (title: string) => {
      await openCard(page);
      await act(page, "index.html", "rename");
      if (title) await page.keyboard.type(title);
      else await page.keyboard.press("Backspace");
      await page.keyboard.press("Enter");
    };
    await rename("Notes");
    await expect.poll(titles).toEqual(["Notes", "Notes", "Notes"]);
    expect(await file()).toContain("= Thesis");
    expect(await paper<string>(`r.querySelector(".code.full .ta").value`)).toContain("= Thesis");
    await rename("");
    await expect.poll(titles).toEqual(["Thesis", "Thesis", "Thesis"]);
    // The PDF is made in the browser, and the frame lets the download through.
    const [download] = await Promise.all([page.waitForEvent("download"), click(".erga-btn")]);
    expect(download.suggestedFilename()).toBe("Thesis.pdf");
    expect(
      readFileSync(await download.path())
        .subarray(0, 5)
        .toString()
    ).toBe("%PDF-");
  });

  test("a reader gets the typeset paper with the PDF alone", async ({ tab }) => {
    await openTab(tab, address);
    await typeset();
    await expect.poll(bar).toBe("PDF");
    expect(await page.title()).toBe("Thesis");
    expect(await paper<boolean>(`r.querySelector(".master svg").textContent.includes("Thesis")`)).toBe(true);
  });
});

journey("the Typst template served as it is, on a plain server", () => {
  const SITE = "https://site.example/";

  test("the page typesets its file with a pencil of its own, and keeps an edit in the browser", async ({ tab }) => {
    const page = tab.page;
    await servedAsItIs(page, s, SITE);
    const paper = <T>(expr: string) =>
      page.evaluate(
        `(() => { const r = document.querySelector("[data-typeset]")?.shadowRoot; return r ? (${expr}) : null; })()`
      ) as Promise<T>;
    await page.goto(`${SITE}typst/index.html`);
    await expect
      .poll(() => paper<boolean>(`!!r.querySelector(".master svg") && !r.querySelector(".paper.plain")`), { timeout: 20_000 })
      .toBe(true);
    expect(await paper<string>(`r.querySelector(".bar").textContent`)).toBe("EditPDF");
    await page.locator("[data-typeset] .erga-btn").first().click();
    await page.locator("[data-typeset] .blk").nth(1).click();
    await page.keyboard.type(" Kept.");
    await expect
      .poll(() =>
        page.evaluate(() => (JSON.parse(localStorage.getItem("erga-typeset:/typst/main.typ") ?? "null") as { text: string } | null)?.text)
      )
      .toContain("a new section. Kept.\n");
    expect(await paper<string>(`r.querySelector(".news.draft .kept").textContent`)).toBe("Edits are kept in this browser only.");
  });
});
