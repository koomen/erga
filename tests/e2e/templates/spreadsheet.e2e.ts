// The Spreadsheet template: a new document from the template in the editor, with real keys, the file on the server and
// an agent's edit, then a new load as a reader; and the same page on a plain server. The grid is the shared part
// /erga/sheet.js (templates/shared/sheet.js); its formulas and its page API have unit tests
// (tests/unit/templates/template-spreadsheet.test.ts).
//
// T7, budget 4 s (tests/e2e/budget.ts). The risk it covers: A spreadsheet shows a wrong result, saves a result or loses
// a typed cell, misses an agent's edit, lets a reader edit, does not run on a plain server, loads Erga's text editor,
// or sorts a column without its rows, hides rows in the file, or finds only the cells in view.
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { clickInPage, pressOn } from "../helpers/press";
import { idOf, runTool } from "../helpers/tools";
import { editorReady, ergaScripts, exportPdfCheck, inPage, newDoc, openTab, servedAsItIs, touch } from "./templates";

const s = await servers.main();

journey("the Spreadsheet template: a grid with formulas", () => {
  let page: Page;
  let id = "",
    address = "";
  /** What cells show ("A3": the result of its formula), and what was typed in one. */
  const shown = (...refs: string[]) => inPage<string[]>(page, `${JSON.stringify(refs)}.map((r) => window.sheet?.text(r))`);
  const typed = (ref: string) => inPage<string>(page, `window.sheet?.formula(${JSON.stringify(ref)})`);
  /** The sheet's table in the file, as the server has it: its cells with content, row by row (not its empty cells around them). */
  const file = async () => {
    // (Without the marks of the cells' last edits, <!--2-->, which go by themselves some seconds later.)
    const html = (await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text()).replace(/<!--[\d.]+-->/g, "");
    const table = /<table class="sheet"[^>]*>([^]*?)<\/table>/.exec(html)?.[1] ?? "";
    /** A list without the empty items at its end. */
    const cut = <T>(list: T[], empty: (x: T) => boolean) => {
      let n = list.length;
      while (n && empty(list[n - 1])) n--;
      return list.slice(0, n);
    };
    const rows = [...table.matchAll(/<tr>([^]*?)<\/tr>/g)].map((r) =>
      cut(
        [...r[1].matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map((c) => c[1]),
        (c) => !c
      )
    );
    return cut(rows, (r) => !r.length);
  };
  /** Selects a cell as a person does without a mouse on it: its name in the name box, then Enter. The keys are the grid's then. */
  async function goTo(ref: string) {
    await clickInPage(page, page.frameLocator("#frame").locator(".sg-name"));
    await page.keyboard.type(ref);
    await page.keyboard.press("Enter");
    await expect
      .poll(() => inPage<string>(page, `document.querySelector(".sg-name").value + " " + document.activeElement.className`))
      .toBe(`${ref} sg-ed`);
  }

  test("/new?template=spreadsheet makes a document; typed cells and a formula show its result, and the file holds what was typed; undo and redo; an agent's edit and the document's own function show; undo of rows keeps the agent's cells", async ({
    tab,
  }) => {
    page = tab.page;
    const made = await newDoc(s, "spreadsheet");
    expect(made.status).toBe(302);
    address = made.address;
    id = await idOf(address);
    await openTab(tab, `${address}?edit`, { width: 1200, height: 800 });
    await editorReady(page);
    // The page has an editor of its own, and says so (ergaEditor.register): Erga loads room sync, never its text editor.
    expect(await ergaScripts(page)).toEqual({ room: true, text: false, inline: 1 });
    await expect.poll(() => inPage<string>(page, `document.querySelector(".sg")?.dataset.view`)).toBe("desk");
    // Real keys: Enter goes down, and a formula's result shows in its cell.
    await goTo("A1");
    for (const text of ["2", "3", "=sum(a1:a2"]) {
      await page.keyboard.type(text);
      await page.keyboard.press("Enter");
    }
    await expect.poll(() => shown("A1", "A2", "A3")).toEqual(["2", "3", "5"]);
    expect(await inPage<string>(page, `document.querySelector(".sg-name").value`)).toBe("A4");
    // The file has what was typed, never a result.
    await expect.poll(file).toEqual([["2"], ["3"], ["=SUM(A1:A2)"]]);
    // Undo takes the formula back, in the file too; redo gives it again.
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(file).toEqual([["2"], ["3"]]);
    expect(await shown("A3")).toEqual([""]);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(file).toEqual([["2"], ["3"], ["=SUM(A1:A2)"]]);
    // An agent's edit (the page's own API) shows at once, with no reload: a formula on the person's cells, and the
    // document's own function (functions.js).
    await inPage(page, "window.same = true");
    const done = await runTool(s.root, "call_edit", {
      document: id,
      path: "index.html",
      edit: "set_cells",
      input: { at: "B1", values: [["=A3*2", "=WITH_TAX(100)"]] },
    });
    expect(done.ok).toBe(true);
    await expect.poll(() => shown("B1", "C1")).toEqual(["10", "108.75"]);
    expect(await inPage<boolean>(page, "window.same")).toBe(true);
    // The person's next change follows it: the result of the agent's formula changes.
    await goTo("A1");
    await page.keyboard.type("7");
    await page.keyboard.press("Enter");
    await expect.poll(() => shown("A3", "B1")).toEqual(["10", "20"]);
    await expect.poll(file).toEqual([["7", "=A3*2", "=WITH_TAX(100)"], ["3"], ["=SUM(A1:A2)"]]);
    // Undo of rows keeps another's work. A deleted row comes back after the agent's change in another row, which
    // keeps its place under it (the undo was refused, and its step was lost).
    const agent = (cells: Record<string, string>) =>
      runTool(s.root, "call_edit", { document: id, path: "index.html", edit: "set_cells", input: { cells } });
    const menu = async (label: string) => {
      await page.keyboard.press("Shift+F10");
      await clickInPage(page, page.frameLocator("#frame").locator(".sg-menu [role=menuitem]", { hasText: label }));
    };
    await goTo("A2");
    await menu("Delete row");
    await expect.poll(file).toEqual([["7", "=A2*2", "=WITH_TAX(100)"], ["=SUM(A1:A1)"]]);
    expect((await agent({ D2: "x" })).ok).toBe(true);
    await expect.poll(() => shown("D2")).toEqual(["x"]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(file).toEqual([["7", "=A3*2", "=WITH_TAX(100)"], ["3"], ["=SUM(A1:A2)", "", "", "x"]]);
    // A new row above row 2, and the agent types in it: undo says why not, and nothing goes (the row went, with the
    // agent's text).
    await menu("Insert row above");
    const after = [["7", "=A4*2", "=WITH_TAX(100)"], ["theirs"], ["3"], ["=SUM(A1:A3)", "", "", "x"]];
    await expect.poll(file).toEqual(after.map((row, i) => (i == 1 ? [] : row)));
    expect((await agent({ A2: "theirs" })).ok).toBe(true);
    await expect.poll(() => shown("A2")).toEqual(["theirs"]);
    await page.keyboard.press("ControlOrMeta+z");
    const toast = () => inPage<string>(page, `document.querySelector(".sg-toast:not([hidden])")?.textContent ?? ""`);
    await expect.poll(toast).toBe("Row 2 has newer content (A2): this step is not undone while it is there.");
    expect(await file()).toEqual(after);
    // Another's edit of rows since: the step's rows are not where it has them, and it says that it can not go back.
    const rows = await runTool(s.root, "call_edit", { document: id, path: "index.html", edit: "insert_rows", input: { before: 1 } });
    expect(rows.ok).toBe(true);
    await expect.poll(() => shown("A2")).toEqual(["7"]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(toast).toBe("Rows or columns changed since: this step can not be taken back.");
    expect((await file()).slice(1)).toEqual([["7", "=A5*2", "=WITH_TAX(100)"], ["theirs"], ["3"], ["=SUM(A2:A4)", "", "", "x"]]);
    // An agent gives a column its format (the page's own API): the file keeps it on the table, and the result shows in it.
    const format = await runTool(s.root, "call_edit", {
      document: id,
      path: "index.html",
      edit: "set_format",
      input: { range: "C:C", format: "0.0" },
    });
    expect(format.ok).toBe(true);
    await expect.poll(() => shown("C2")).toEqual(["108.8"]);
    expect(await (await fetch(`${s.root}/d/${id}/doc/index.html`)).text()).toContain(' data-formats="C:0.0"');
    // (Column E: the header and the order that the sort below goes by.)
    const more = { C6: "A text that the next cell cuts", D6: "https://example.com/x", E1: "Order", E2: "0", E3: "2", E4: "1", E5: "3" };
    expect((await agent(more)).ok).toBe(true);
    // An agent keeps the first row in place (the page's own API; a person has no control for it): the grid draws
    // that row in its frozen layer.
    const freeze = await runTool(s.root, "call_edit", { document: id, path: "index.html", edit: "set_freeze", input: { rows: 1 } });
    expect(freeze.ok).toBe(true);
    await expect.poll(() => inPage<string>(page, `document.querySelector(".sg-fz-r .sg-c")?.textContent`)).toBe("Order");
    // Erga's find key opens the sheet's own find, which looks in every cell, not only in those in view.
    await goTo("A2");
    await page.keyboard.press("ControlOrMeta+f");
    await expect
      .poll(() => inPage<string>(page, `document.querySelector(".sg-panel").dataset.kind + " " + document.activeElement.className`))
      .toBe("find sg-q-text");
    await page.keyboard.press("Escape");
    // A sort of the table's rows (the panel of the header's arrow, the sort's one place, here by its key) and its undo before the sort's
    // answer is there (the editor's answer to the page is held back here, as a slow one is): the undo waits for it,
    // and takes the sort back.
    const rows34 = async () => (await file()).slice(2, 4).map((row) => row[0]);
    const unsorted = await rows34();
    await inPage(
      page,
      `(() => {
        const real = window.__ergaCall;
        window.__ergaCall = (edit, input) => {
          const answer = real(edit, input);
          if (edit != "sort_rows") return answer;
          return new Promise((done) => (window.letGo = () => ((window.__ergaCall = real), answer.then(done))));
        };
      })()`
    );
    await goTo("E3");
    await page.keyboard.press("ControlOrMeta+Shift+l");
    expect(await inPage<string>(page, `document.activeElement.textContent`)).toBe("Sort A to Z");
    await page.keyboard.press("Enter");
    await expect.poll(rows34).toEqual(["3", "theirs"]);
    await page.keyboard.press("ControlOrMeta+z");
    await inPage(page, `window.letGo()`);
    await expect.poll(rows34).toEqual(unsorted);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(rows34).toEqual(["3", "theirs"]);
    // (The redo made the sort again: the undo was a step, not a refusal that left the rows sorted.)
    expect(await toast()).not.toBe("Nothing to redo.");
    // An agent's text in a sorted row since: the sort's undo would move other rows than its own, and says that it can not.
    expect((await agent({ A4: "more" })).ok).toBe(true);
    await expect.poll(() => shown("A4")).toEqual(["more"]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(toast).toBe("These rows changed since: this step can not be taken back.");
    expect(await rows34()).toEqual(["3", "more"]);
  });

  test("a new load as a reader shows the same results from the file; the sheet is read only: a key changes nothing, and a notice says how to edit", async ({
    tab,
  }) => {
    await openTab(tab, address);
    await expect.poll(() => shown("A5", "B2", "C2")).toEqual(["10", "20", "108.8"]);
    expect(await typed("A5")).toBe("=SUM(A2:A4)");
    // A reader has no formula bar, no format row and no "+": the grid, and the sheets' tabs.
    const frame = page.frameLocator("#frame");
    expect(
      await inPage<string[]>(page, `[".sg-bar", ".sg-fmt", ".sg-add"].map((c) => getComputedStyle(document.querySelector(c)).display)`)
    ).toEqual(["none", "none", "none"]);
    await clickInPage(page, frame.locator(".sg-c", { hasText: /^7$/ }));
    await page.keyboard.type("9");
    await expect
      .poll(() => inPage<string>(page, `document.querySelector(".sg-toast:not([hidden])")?.textContent ?? ""`))
      .toBe("Read only. Turn on the pencil to edit.");
    expect(await shown("A2")).toEqual(["7"]);
    expect((await file())[1][0]).toBe("7");
    // A press on a cell whose text is cut shows the whole text at the cell.
    await clickInPage(page, frame.locator(".sg-c", { hasText: /^A text that/ }));
    await expect
      .poll(() => inPage<string>(page, `document.querySelector(".sg-tip:not([hidden])")?.textContent ?? ""`))
      .toBe("A text that the next cell cuts");
    // A reader's click on a cell that holds an address opens it.
    await inPage(page, `window.open = (url) => ((window.opened = url), null)`);
    await clickInPage(page, frame.locator(".sg-c.sg-link"));
    expect(await inPage<string>(page, `window.opened`)).toBe("https://example.com/x");
    // Spreadsheet PDF: landscape sheet; beforeprint builds plain table with evaluated formula values.
    const pdf = await exportPdfCheck(s, id);
    expect([pdf.status, pdf.contentType, pdf.header, pdf.eof]).toEqual([200, "application/pdf", "%PDF-", true]);
    expect(pdf.pages).toBeGreaterThanOrEqual(1);
    expect(pdf.box![0]).toBeGreaterThan(pdf.box![1]);
    const printed = await inPage<{ text: string; rows: number; head: number }>(
      page,
      `(() => { dispatchEvent(new Event("beforeprint")); const r = { text: document.querySelector(".sg-print").textContent, rows: document.querySelectorAll(".sg-print tr").length, head: document.querySelectorAll(".sg-print thead tr").length }; dispatchEvent(new Event("afterprint")); return r; })()`
    );
    // (The frozen row is the printed table's head: paper has it on each page.)
    expect(printed.head).toBe(1);
    expect(printed.text).toContain("108.8");
    expect(printed.text).toContain("20");
    expect(printed.rows).toBe(6);
  });
});

journey("the Spreadsheet template served as it is, on a plain server", () => {
  const SITE = "https://site.example/";

  test("the grid shows and works out a formula from real keys; the change is in the page's table, and a line says it is not saved; an empty sheet's line, the format row and its undo; at a phone's width the formula bar is under the grid", async ({
    tab,
  }) => {
    const page = tab.page;
    await servedAsItIs(page, s, SITE);
    const url = `${SITE}spreadsheet/index.html`;
    await page.goto(url);
    await expect.poll(() => page.evaluate(() => document.querySelector<HTMLElement>(".sg")?.dataset.view)).toBe("desk");
    await pressOn(page, ".sg-name");
    await page.keyboard.type("A1");
    await page.keyboard.press("Enter");
    await page.keyboard.type("4");
    await page.keyboard.press("Tab");
    await page.keyboard.type("=a1*2+with_tax(100)");
    // The formula's text has its reference in the colour of its box in the grid.
    expect(
      await page.evaluate(() =>
        [...document.querySelectorAll(".sg-ed + .sg-mirror:not([hidden]) span")].map((e) => e.className + " " + e.textContent)
      )
    ).toEqual(["sg-ref-0 a1"]);
    await page.keyboard.press("Enter");
    const cells = () =>
      page.evaluate(() => ({
        shown: [...document.querySelectorAll(".sg-c")].map((c) => c.textContent),
        // (The cells with content: the table has empty ones around them.)
        table: [...document.querySelectorAll("table.sheet td")].map((c) => c.textContent).filter(Boolean),
        status: document.querySelector(".sg-status")?.textContent,
      }));
    await expect.poll(cells).toEqual({
      shown: ["4", "116.75"],
      table: ["4", "=A1*2+WITH_TAX(100)"],
      status: "Not saved: this page is on a plain server.",
    });
    // The look is Erga's, from the same shared files: its tokens, and its typeface loaded.
    expect(await page.evaluate(() => getComputedStyle(document.querySelector(".sg-active")!).borderTopColor)).toBe("rgb(59, 124, 240)");
    await expect
      .poll(() =>
        page.evaluate(() =>
          document.fonts.ready.then(() => [...document.fonts].some((f) => /Erga Inter/.test(f.family) && f.status == "loaded"))
        )
      )
      .toBe(true);
    // Selections, fill, copy and paste with real keys.
    const goTo = async (ref: string) => {
      await pressOn(page, ".sg-name");
      await page.keyboard.type(ref);
      await page.keyboard.press("Enter");
    };
    const typed = (...refs: string[]) => page.evaluate((refs) => refs.map((r) => (window as any).sheet.formula(r)), refs);
    const enter = async (ref: string, text: string) => {
      await goTo(ref);
      await page.keyboard.type(text);
      await page.keyboard.press("Enter");
    };
    await enter("A2", "5");
    await enter("C1", "=a1:a2");
    await enter("D1", "=a1*2");
    // Shift+Space on a selection made upward takes its rows, not the last one alone.
    await goTo("A2");
    await page.keyboard.press("Shift+ArrowUp");
    await page.keyboard.press("Shift+Space");
    expect(await page.evaluate(() => document.querySelector<HTMLInputElement>(".sg-name")!.value)).toBe("1:2");
    // Ctrl+D on a whole column fills its first cell down to the sheet's last row with content, and no further.
    await goTo("D1");
    await page.keyboard.press("Control+Space");
    await page.keyboard.press("ControlOrMeta+d");
    await expect.poll(async () => (await cells()).table).toEqual(["4", "=A1*2+WITH_TAX(100)", "=A1:A2", "=A1*2", "5", "=A2*2"]);
    // A cell that a block spilled into copies as its value. A copy from this sheet moves its references where it is
    // pasted; the same text from another app is that text (it was pasted as the sheet's last copy).
    const paste = async (from: string | null, to: string) => {
      if (from) {
        await goTo(from);
        await page.keyboard.press("ControlOrMeta+c");
      }
      await goTo(to);
      await page.keyboard.press("ControlOrMeta+v");
    };
    await paste("C2", "F1");
    await paste("D1", "F2");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(SITE).origin });
    // The paste with Shift takes the values alone: what D1 shows, not its formula. (A headless Chromium makes no paste
    // for that key: the paste comes from here, with the clipboard's own text and table.)
    await goTo("F4");
    await page.keyboard.press("ControlOrMeta+Shift+v");
    await page.evaluate(async () => {
      const [item] = await navigator.clipboard.read(),
        data = new DataTransfer();
      for (const type of item.types) data.setData(type, await (await item.getType(type)).text());
      document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await expect.poll(() => typed("F4")).toEqual(["8"]);
    await page.evaluate(() => navigator.clipboard.writeText("=A1*2"));
    await paste(null, "F3");
    await expect.poll(() => typed("F1", "F2", "F3")).toEqual(["5", "=C2*2", "=A1*2"]);
    // A cell with two texts (two edits of one moment): the typed one wins over the one that an edit of rows moved
    // there, whose mark knows more such edits.
    await page.evaluate(() => (document.querySelector("table.sheet td")!.innerHTML = "<!--1.1-->=B9<!--1-->typed"));
    await expect.poll(() => typed("A1")).toEqual(["typed"]);
    // Each sheet keeps its place while a formula on another sheet points at it.
    await goTo("A200");
    const top = () => page.evaluate(() => document.querySelector(".sg-scroll")!.scrollTop);
    const place = await top();
    expect(place).toBeGreaterThan(0);
    await pressOn(page, ".sg-add");
    await page.keyboard.type("=");
    await pressOn(page, ".sg-tab");
    expect(await top()).toBe(place);
    await page.keyboard.press("Escape");
    // A new sheet is empty: it says so in one line with no button, which is no part of the page's table (a start is
    // an agent's work). A pasted table's row of names over its numbers is drawn as a header.
    const sheet2 = () => page.evaluate(() => document.querySelectorAll("table.sheet")[1].textContent!.trim());
    expect([await page.evaluate(() => document.querySelector(".sg-empty")!.textContent), await sheet2()]).toEqual([
      "Type in a cell, or ask an agent for a start.",
      "",
    ]);
    const budget = ["Item\tPlanned\tActual\tLeft", "Rent\t$1,200.00\t$1,200.00\t=B2-C2", "Food\t$400.00\t$362.50\t=B3-C3"];
    budget.push("Travel\t$150.00\t$89.00\t=B4-C4", "Total\t=SUM(B2:B4)\t=SUM(C2:C4)\t=B5-C5");
    await page.evaluate((text) => navigator.clipboard.writeText(text), budget.join("\n"));
    await paste(null, "A1");
    await goTo("A1");
    const looks = (...refs: string[]) =>
      page.evaluate(
        (refs) => ({
          shown: refs.map((r) => (window as any).sheet.text("Sheet2!" + r)),
          head: [...document.querySelectorAll(".sg-c.sg-th")].map((c) => c.textContent),
          empty: document.querySelector<HTMLElement>(".sg-empty")!.hidden,
          foot: document.querySelector(".sg-status")!.textContent,
        }),
        refs
      );
    await expect
      .poll(() => looks("B5", "D3"))
      .toEqual({
        shown: ["$1,750.00", "$37.50"],
        head: ["Item", "Planned", "Actual", "Left"],
        empty: true,
        foot: "Not saved: this page is on a plain server.",
      });
    // The format row with real presses, on the cells B2:B4 (Shift with the arrows): fewer decimals twice, then bold
    // with its key. The table keeps each as the cell's own format and style; the foot's sum keeps the unit.
    await goTo("B2");
    await page.keyboard.press("Shift+ArrowDown");
    await page.keyboard.press("Shift+ArrowDown");
    await pressOn(page, ".sg-f-less");
    await pressOn(page, ".sg-f-less");
    await page.keyboard.press("ControlOrMeta+b");
    const b2 = () =>
      page.evaluate(() => {
        const td = [...document.querySelectorAll("table.sheet")[1].querySelectorAll("td")].find((c) => c.textContent == "$1,200.00")!;
        return [td.getAttribute("style"), td.dataset.format];
      });
    await expect.poll(b2).toEqual(["font-weight: bold", "$#,##0"]);
    expect((await looks("B2", "B5")).shown).toEqual(["$1,200", "$1,750"]);
    expect(await page.evaluate(() => document.querySelector(".sg-status")!.textContent)).toBe("Sum $1,750.00   Average $583.33   Count 3");
    // A fill from the row's menu is a token in the cell's style. Undo takes each look back, one step each.
    const item = (label: string) => page.locator(".sg-menu [role=menuitem]", { hasText: label }).click();
    await pressOn(page, ".sg-f-fill");
    await item("Yellow");
    await expect.poll(b2).toEqual(["font-weight: bold; background: var(--sg-fill-yellow)", "$#,##0"]);
    for (let i = 0; i < 3; i++) await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(b2).toEqual([null, "$#,##0.0"]);
    // A whole column's format is the column's own, on the table; undo takes it off, and gives the cell its own back.
    const table2 = () => page.evaluate(() => (document.querySelectorAll("table.sheet")[1] as HTMLElement).dataset.formats ?? null);
    await goTo("B2");
    await page.keyboard.press("Control+Space");
    await pressOn(page, ".sg-f-num");
    await item("Percent");
    await expect.poll(async () => [await table2(), ...(await b2())]).toEqual(["B:0%", null, undefined]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => [await table2(), ...(await b2())]).toEqual([null, null, "$#,##0.0"]);
    // A copied cell takes its format with it, and undo of the paste takes it away again.
    const g2 = () => page.evaluate(() => (window as any).sheet.text("Sheet2!G2"));
    await paste("B2", "G2");
    await expect.poll(g2).toBe("$1,200.0");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(g2).toBe("");
    // A table. The header's arrow sorts the rows under it whole, a formula with its row, in one step for undo.
    const left = () => page.evaluate(() => ["A2", "D2"].map((r) => (window as any).sheet.text("Sheet2!" + r)));
    const arrow = async () => {
      await page.hover(".sg-c.sg-head");
      await pressOn(page, '.sg-arrow[data-c="0"]');
    };
    await arrow();
    await pressOn(page, ".sg-p-az");
    await expect.poll(left).toEqual(["Food", "$37.50"]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(left).toEqual(["Rent", "$0.00"]);
    // The arrow filters the rows for this person: the address keeps the filter, the page's table keeps every row,
    // the foot counts the rows that show, and the arrow keys step over a hidden row. "Clear" shows all again.
    const heads = () =>
      page.evaluate(() =>
        [...document.querySelectorAll(".sg-rh")]
          .map((e) => +e.textContent!)
          .sort((a, b) => a - b)
          .slice(0, 4)
      );
    await arrow();
    await page.locator(".sg-p-list label", { hasText: "Food" }).click();
    await pressOn(page, ".sg-p-done");
    await goTo("A2");
    await page.keyboard.press("ArrowDown");
    await expect
      .poll(async () => [
        await heads(),
        ...(await page.evaluate(() => [document.querySelector(".sg-fnote")!.textContent, location.hash])),
        await sheet2().then((text) => text.includes("Food")),
      ])
      .toEqual([[1, 2, 4, 5], "3 of 4 rowsClear", "#Sheet2!A4;A!=Food", true]);
    // Delete on a selection over the hidden row leaves that row's cell, and a fill over it is refused: nothing
    // changes out of sight.
    const names = () => typed("Sheet2!A2", "Sheet2!A3", "Sheet2!A4");
    await page.keyboard.press("Shift+ArrowUp");
    await page.keyboard.press("Delete");
    await expect.poll(names).toEqual(["", "Food", ""]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(names).toEqual(["Rent", "Food", "Travel"]);
    await page.keyboard.press("ControlOrMeta+d");
    await expect
      .poll(() => page.evaluate(() => document.querySelector(".sg-toast:not([hidden])")?.textContent))
      .toBe("The filter hides rows here: clear it to change them.");
    expect(await names()).toEqual(["Rent", "Food", "Travel"]);
    await pressOn(page, ".sg-fnote button");
    await expect.poll(heads).toEqual([1, 2, 3, 4]);
    // A link carries a filter: the address's one hides its rows.
    await page.goto(`${url}#Sheet2!A1;A=Food`);
    await expect.poll(heads).toEqual([1, 3, 6, 7]);
    await pressOn(page, ".sg-fnote button");
    // A column's menu holds the acts on the column alone: the freeze is an agent's (set_freeze), and a double click
    // on the column's edge fits its width.
    await page.locator(".sg-ch", { hasText: /^A$/ }).click({ button: "right" });
    expect(
      await page.evaluate(() => [...document.querySelectorAll(".sg-menu [role=menuitem]")].map((e) => e.firstChild!.textContent))
    ).toEqual(["Cut", "Copy", "Paste", "Fill down", "Clear", "Bold", "Insert column left", "Insert column right", "Delete column"]);
    await page.keyboard.press("Escape");
    // A freeze (the page's own edit, as an agent calls it) keeps its rows and columns in place wherever the grid
    // scrolls: the row in a layer, the corner's cell in a layer of its own.
    const freeze = (n: number) =>
      page.evaluate((n) => (window as any).sheet.edit("set_freeze", { sheet: "Sheet2", rows: n, columns: n }), n);
    const frozen = () =>
      page.evaluate(() =>
        [".sg-fz-r", ".sg-fz-x"].map((layer) => [...document.querySelectorAll(layer + " .sg-c")].map((c) => c.textContent).join(" "))
      );
    await freeze(1);
    await goTo("A200");
    await expect.poll(frozen).toEqual(["Planned Actual Left", "Item"]);
    expect(await page.evaluate(() => document.querySelector(".sg-fz-r .sg-c")!.getBoundingClientRect().top)).toBeLessThan(120);
    await freeze(0);
    await expect.poll(frozen).toEqual(["", ""]);
    // Find counts the cells with a text in every sheet; "Replace all" says how many it changes, and is one step.
    await page.keyboard.press("ControlOrMeta+f");
    await page.keyboard.type("tra");
    await page.keyboard.press("Enter");
    await pressOn(page, ".sg-q-with");
    await page.keyboard.type("Trips");
    expect(
      await page.evaluate(() => [
        document.querySelector<HTMLInputElement>(".sg-name")!.value,
        ...[".sg-q-count", ".sg-q-all"].map((c) => document.querySelector(c)!.textContent),
      ])
    ).toEqual(["A4", "1 of 1", "Replace all 1"]);
    await pressOn(page, ".sg-q-all");
    await expect.poll(() => typed("Sheet2!A4")).toEqual(["Tripsvel"]);
    await page.keyboard.press("Escape");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => typed("Sheet2!A4")).toEqual(["Travel"]);
    // Money and a plain number have no sum together: the foot counts them.
    await enter("F2", "5");
    await goTo("D2");
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Shift+ArrowRight");
    await expect.poll(() => page.evaluate(() => document.querySelector(".sg-status")!.textContent)).toBe("Count 2");
    // An error says why at its cell.
    await enter("F1", "=1/0");
    await goTo("F1");
    await expect.poll(() => page.evaluate(() => document.querySelector(".sg-tip:not([hidden])")?.textContent)).toBe("Division by zero.");
    // A cell that opens an address says how under it, and a click with ⌘ (Ctrl) opens it.
    await enter("G2", '=HYPERLINK("https://example.com/shop","Shop")');
    await goTo("G2");
    const tip = () => page.evaluate(() => document.querySelector(".sg-tip:not([hidden])")?.textContent);
    await expect.poll(tip).toMatch(/^https:\/\/example\.com\/shop \((⌘|Ctrl)-click opens it\)$/);
    await page.evaluate(() => (window.open = (url) => (((window as any).opened = url), null)));
    // (A plain click with the pencil selects the cell, as any click does.)
    for (const [modifiers, opened] of [
      [[], undefined],
      [["ControlOrMeta"], "https://example.com/shop"],
    ] as const) {
      await page.locator(".sg-c.sg-link").click({ modifiers: [...modifiers] });
      expect(await page.evaluate(() => (window as any).opened)).toBe(opened);
    }
    // A finger has no ⌘: its tap on the cell shows the address under it as a link to tap.
    await goTo("G4");
    const at = (await page.locator(".sg-c.sg-link").boundingBox())!;
    await touch(page, [{ x: at.x + 8, y: at.y + at.height / 2 }]);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const tip = document.querySelector<HTMLElement>(".sg-tip:not([hidden])");
          return tip && [tip.querySelector("a")?.getAttribute("href"), getComputedStyle(tip).pointerEvents];
        })
      )
      .toEqual(["https://example.com/shop", "auto"]);
    // A phone's width: the bar is under the grid, and nothing is wider than the window.
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.querySelector<HTMLElement>(".sg")?.dataset.view)).toBe("phone");
    expect(
      await page.evaluate(() => {
        const top = (c: string) => document.querySelector(c)!.getBoundingClientRect().top;
        return [top(".sg-bar") > top(".sg-scroll"), document.documentElement.scrollWidth <= innerWidth];
      })
    ).toEqual([true, true]);
    // A selection of cells has a strip of its acts (Fill writes the first cell down), and Format opens the format row.
    await goTo("C2");
    await page.keyboard.press("Shift+ArrowDown");
    await expect.poll(() => page.evaluate(() => document.querySelector<HTMLElement>(".sg-strip")!.hidden)).toBe(false);
    await pressOn(page, ".sg-s-fill");
    await expect.poll(() => typed("Sheet2!C3")).toEqual(["$1,200.00"]);
    await pressOn(page, ".sg-f-open");
    expect(
      await page.evaluate(() => [
        document.querySelector(".sg")!.classList.contains("sg-fmt-on"),
        getComputedStyle(document.querySelector(".sg-fmt")!).display,
      ])
    ).toEqual([true, "flex"]);
    // The page's own edits of the tabs, as an agent makes them: a copy of a sheet, then that copy moved before the
    // first sheet. The tabs follow; the sheet in view stays in view, and no table moves in the page.
    await page.evaluate(async () => {
      const sheet = (window as any).sheet;
      await sheet.edit("add_sheet", { name: "Plan", copy: "Sheet2" });
      await sheet.edit("move_sheet", { sheet: "Plan", before: "Sheet1" });
    });
    await expect
      .poll(() =>
        page.evaluate(() => ({
          tabs: [...document.querySelectorAll(".sg-tab")].map((t) => t.textContent + (t.classList.contains("sg-on") ? " (on)" : "")),
          tables: [...document.querySelectorAll<HTMLElement>("table.sheet")].map((t) => t.dataset.name),
          copy: (window as any).sheet.text("Plan!A1"),
        }))
      )
      .toEqual({ tabs: ["Plan", "Sheet1", "Sheet2 (on)"], tables: ["Sheet1", "Sheet2", "Plan"], copy: "Item" });
    // Another person's move changes a table's place alone: the tabs follow it.
    await page.evaluate(() => (document.querySelector<HTMLElement>('table.sheet[data-name="Plan"]')!.dataset.order = "9"));
    await expect
      .poll(() => page.evaluate(() => [...document.querySelectorAll(".sg-tab")].map((t) => t.textContent)))
      .toEqual(["Sheet1", "Sheet2", "Plan"]);
    await page.setViewportSize(size);
  });
});
