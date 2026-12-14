// The Typst template: a paper that Typst typesets in the browser from the file beside its page (main.typ). In the
// editor a key in a block is an edit of that file, an agent's edit shows at once, and the PDF is a download. A reader
// gets the typeset paper. (The same page on a plain server, with a pencil of its own: typst-plain.e2e.ts.)
//
// T4, budget 12.5 s (tests/e2e/budget.ts). The risk it covers: A Typst paper is not typeset or its document title fails
// to follow the heading before or after a manual override; a key in it does not reach its file, or an agent's edit does
// not show; its PDF does not download, or Export calls it print; a reader gets the pencil; the paper loads Erga's text
// editor. The document's zoom lays a paper out or typesets it again, scales its bar, or puts a key at a level in the
// wrong block; a level is not kept over a load. Zoomed, the paper is under the agent's panel or not in the middle of
// the part beside it, a key out of sight does not bring the paper across, or Side by side is cut to one pane. What a
// zoom step styles and lays out in the paper differs from the counts the journey holds (its root got the level: each
// element styled again), or Source comes in moving instead of at once where it ends. Fit does not fill the part beside
// the panel as it opens and closes. Undo or redo does not reach the file, or Backspace does not join a paragraph of two
// lines. The screen changes prose that looks like a page rule, shows a rule's text after a bracket in a comment, leaves
// a block without its part of the picture under columns or a floating figure, or sends a link to another page's place;
// Find's match is not in its block while someone edits, or print has no picture. What Typst says is wrong is not on its
// block and under the block's source, with its line and hint, or not in Erga's card with a way to each; a picture that
// is not in the folder stops the paper instead of a stand-in; the document does not hear an error for the agent that
// wrote it; a card comes up over someone's typing, or stays after the fix. An error that went to the agent with "Fix
// with agent" is not on the card again when the agent's work leaves it. The screen drops a paper's own fill or puts the
// theme's ink on it; an equation or a table wider than the page is cut or squeezed instead of scrolling in its place.
// Pages does not show the paper's pages as its PDF has them (the header, white in a dark theme), holds the picture of
// sheets far out of sight, misses an agent's edit or a changed file that the paper includes, or stays beside the paper;
// a link in a sheet goes nowhere, print from Pages has the sheets, or a problem's Show from Pages shows nothing; the
// bar's count of pages and words is wrong, or is not there when the pencil is taken up. An image dropped on the paper
// or pasted into it is no figure in its source, lands after another block than the one under the pointer, shows only
// when its upload ends, or stays after Undo or its upload's cancel; a file that comes after the paper asked for it does not show until the
// paper changes.
// (13.5 s until the journey on a plain server, 1.5 s, went to a file of its own, T10, as this file passed 48 KB, and
// the steps for a paper's files came, about 1 s, with the step for a click on the bar on its way over Erga's card,
// 0.3 s: 11 s alone, 2026-12-14.)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, openCard } from "../documents/tree-rows";
import { ROOT } from "../helpers/env";
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { dragAt, onDisk, SIGN } from "../helpers/drops";
import { hold } from "../helpers/hold";
import { clickInPage, pointerOnPage, pressOn } from "../helpers/press";
import { cost } from "../helpers/cost";
import { idOf, runTool } from "../helpers/tools";
import { editorReady, ergaScripts, exportPdfCheck, inPage, newDoc, openTab, pageFrame } from "./templates";

const s = await servers.main();

journey("the Typst template: a paper that Typst typesets in the browser", () => {
  let page: Page;
  let address = "";
  let file: () => Promise<string>;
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
  /**
   * How the paper is laid out: its window's width, the engine's picture (its size in points), the layout's kind, and
   * how far under its window's top the paper begins (px of the page: under what Erga's bars cover).
   */
  const laidOut = () =>
    paper<{ window: number; picture: string; wide: boolean; top: number }>(
      `({ window: innerWidth, picture: r.querySelector(".master svg").getAttribute("viewBox"), wide: r.querySelector(".ts").classList.contains("wide"), top: Math.round(r.querySelector(".paper").getBoundingClientRect().top + scrollY) })`
    );
  /**
   * One of the paper's elements as the tab draws it, in px of the screen: its box in the page, at the scale and the
   * place that the viewer draws the page's frame at (the document's zoom).
   */
  const onScreen = async (selector: string, n = 0) => {
    const f = await page.evaluate(() => {
      const el = document.getElementById("frame")!,
        r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, k: r.width / el.offsetWidth };
    });
    const r = await paper<{ x: number; y: number; w: number; h: number }>(
      `(() => { const q = r.querySelectorAll(${JSON.stringify(selector)})[${n}].getBoundingClientRect(); return { x: q.left, y: q.top, w: q.width, h: q.height }; })()`
    );
    return { x: f.x + r.x * f.k, y: f.y + r.y * f.k, width: r.w * f.k, height: r.h * f.k };
  };
  /** Its middle across, its width and its bottom. */
  const drawn = async (selector: string) => {
    const b = await onScreen(selector);
    return { middle: Math.round(b.x + b.width / 2), width: Math.round(b.width), bottom: Math.round(b.y + b.height) };
  };
  /** A click in the middle of one of the paper's elements, where the tab draws it. */
  const clickDrawn = async (selector: string, n = 0) => {
    const b = await onScreen(selector, n);
    await pointerOnPage(page, b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  };
  /** The level in Erga's bar (on a narrow window: the pill in the corner), or null at 100%. */
  const level = () =>
    page.evaluate(() => {
      const b = [document.getElementById("btn-zoom"), document.getElementById("zoom-pill")].find((b) => b?.checkVisibility());
      return b ? b.textContent!.trim() : null;
    });
  const zoomKey = (key: "Equal" | "Minus" | "Digit0") => page.keyboard.press(`ControlOrMeta+${key}`);
  /** The paper's layout at 100% in the wide window, for the reader's step. */
  let wideLayout: Awaited<ReturnType<typeof laidOut>>;

  test("/new?template=typst makes a paper; in the editor a key in a block is an edit of main.typ, an agent's edit shows, Source has the file, and PDF is a download", async ({
    tab,
  }) => {
    page = tab.page;
    const made = await newDoc(s, "typst");
    address = made.address;
    const id = await idOf(address);
    file = async () => (await fetch(`${s.root}/d/${id}/doc/main.typ`)).text();
    expect(await file()).toBe(readFileSync(join(ROOT, "templates/typst/main.typ"), "utf8"));
    await openTab(tab, `${address}?edit`, { width: 1100, height: 800 });
    await editorReady(page);
    // The page has an editor of its own, and says so (ergaEditor.register): Erga loads room sync, never its text editor.
    expect(await ergaScripts(page)).toEqual({ room: true, text: false, inline: 1 });
    await typeset();
    // Erga's pencil is the paper's: its bar has the four modes, and counts the paper's pages and words (Export in the
    // top bar owns PDF inside Erga).
    await expect.poll(bar).toBe("Line by lineSourceSide by sidePages1 page · 19 words");
    // The first block is the paper's title. Its file, the directory, the crumb and the tab all follow the edit.
    const name = async () => (await runTool(s.root, "ls", { document: id })).result.title;
    const titles = () => Promise.all([name(), page.locator("#doc-title-text").textContent(), page.title()]);
    await click(".blk");
    await page.keyboard.press("ControlOrMeta+a");
    // Time the first preview of the new title from the last input, inside the frame, independently of the save.
    await paper(`(() => {
      let last;
      const typed = () => last = performance.now();
      r.addEventListener("input", typed, true);
      const observer = new MutationObserver(() => {
        if (!r.querySelector(".master svg")?.textContent.includes("Draft")) return;
        window.__previewDelay = performance.now() - last;
        observer.disconnect();
        r.removeEventListener("input", typed, true);
      });
      observer.observe(r.querySelector(".master"), { childList: true, subtree: true });
    })()`);
    await page.keyboard.type("= Draft");
    await expect.poll(file).toContain("= Draft");
    await expect.poll(titles).toEqual(["Draft", "Draft", "Draft"]);
    await expect.poll(() => paper<boolean>(`window.__previewDelay != null`)).toBe(true);
    expect(await paper<number>(`window.__previewDelay`)).toBeGreaterThanOrEqual(150);
    const origin = new URL(pageFrame(page)!.url()).origin;
    expect(page.workers().map((w) => w.url())).toContain(`${origin}/erga/typst/worker.js`);
    // A click on a block opens its source under it. A key there is an edit of the file itself, and a bracket or a
    // dollar sign comes with its other half.
    await click(".blk", 1);
    await expect.poll(() => paper<string>(`r.querySelector(".strip .ta")?.value ?? ""`)).toMatch(/^Write in Typst here/);
    const titlePiece = await pageFrame(page)!.locator(".piece svg").first().elementHandle();
    const titleText = await pageFrame(page)!.locator(".master .typst-text").first().elementHandle();
    await page.keyboard.type(" Now $x^2");
    await expect.poll(file).toContain("a new section. Now $x^2$\n");
    // Undo takes the person's own characters out of the file again, and redo puts them back.
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(file).toContain("a new section.\n");
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(file).toContain("a new section. Now $x^2$\n");
    // The page is typeset again from the new text: the block's part of the picture is the page's newest.
    await expect.poll(() => paper<boolean>(`r.querySelector(".master svg").textContent.includes("Now")`)).toBe(true);
    expect(await titlePiece.evaluate((el) => el.isConnected), "typing in the paragraph kept the title’s picture").toBe(true);
    expect(await titleText.evaluate((el) => el.isConnected), "the original title text is still in the SVG").toBe(true);
    // Backspace at the start of a paragraph of two lines joins it to the one before.
    await page.keyboard.press("Enter");
    await page.keyboard.type("Two");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("b");
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Backspace");
    await expect.poll(file).toContain("$x^2$Two\nb\n");
    // An agent's edit of the file shows in the open paper, with no reload. (It also takes the joined lines out again.)
    const edits = [
      { oldText: "Draft", newText: "Thesis" },
      { oldText: "$Two\nb", newText: "$" },
    ];
    expect((await runTool(s.root, "edit", { document: id, path: "main.typ", edits })).ok).toBe(true);
    await expect.poll(() => paper<string>(`r.querySelector(".blk .plainb").textContent`)).toBe("= Thesis");
    // An image dragged from the computer over the paragraph, with the caret in a new line between the title and it:
    // the sign says what it will be. Dropped, Erga keeps it with the document and the paper names it in a figure after
    // that block, which shows it at once, from the file's bytes that are still on their way; the caret is in the
    // caption. An image pasted there is a figure after the caret's block.
    const whole = await file();
    await click(".blk");
    await page.keyboard.press("ControlOrMeta+ArrowDown");
    await page.keyboard.press("Enter");
    await expect.poll(() => paper<number>(`r.querySelectorAll(".blk").length`)).toBe(4);
    const bytes = await hold(page, { url: /\/api\/blobs\//, method: "PUT" });
    const text = await onScreen(".blk", 2);
    const over = await dragAt(page, { x: text.x + text.width / 2, y: text.y + text.height / 2 }, [onDisk("my chart.png")]);
    await expect
      .poll(async () => (await inPage<{ part: string }[]>(page, SIGN)).map((p) => p.part))
      .toEqual(["ghost", "chip Imagea figure after this block"]);
    await over.drop();
    await expect.poll(file).toContain(`Now $x^2$\n\n#figure(image("images/my chart.png"), caption: [])\n\n$ e^(i pi)`);
    await expect.poll(() => paper<number>(`r.querySelectorAll(".master svg image").length`)).toBe(1);
    expect(await bytes.waiting()).toBe(1);
    await bytes.end();
    await page.keyboard.type("Sales");
    const paste = (
      name: string,
      png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
    ) =>
      paper(
        `(() => { const data = new DataTransfer(); data.items.add(new File([Uint8Array.from(atob("${png}"), (c) => c.charCodeAt(0))], "${name}", { type: "image/png" })); r.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true, composed: true })); })()`
      );
    await paste("pasted.png");
    await expect.poll(file).toContain(`caption: [Sales])\n\n#figure(image("images/pasted.png"), caption: [])\n\n$ e^(i pi)`);
    await expect.poll(() => paper<string>(`r.querySelector(".master svg").textContent`)).toMatch(/Figure.1: Sales.*Figure.2: /);
    expect(await paper<number>(`r.querySelectorAll(".master svg image").length`)).toBe(2);
    const kept = () =>
      Promise.all(["my%20chart", "pasted"].map(async (n) => (await fetch(`${s.root}/d/${id}/doc/images/${n}.png`)).status));
    await expect.poll(kept).toEqual([200, 200]);
    // Undo takes each out of the paper again, alone: the pasted figure, the caption, the dropped figure, the new line.
    // The files stay.
    for (const [gone, stays] of [
      ["pasted.png", "caption: [Sales]"],
      ["Sales", "#figure"],
      ["#figure", "\n\n\n"],
      ["\n\n\n", whole],
    ]) {
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(file).not.toContain(gone);
      expect(await file()).toContain(stays);
    }
    // Another image, pasted: its upload is cancelled on Erga's card, and the file has its figure no more.
    const late = await hold(page, { url: /\/api\/blobs\//, method: "PUT" });
    await paste("late.png", "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQUDD4DwACBAFgjby7cQAAAABJRU5ErkJggg==");
    await expect.poll(file).toContain("images/late.png");
    await pressOn(page, "#alerts .alerts-pill");
    await pressOn(page, '#alerts [data-action="cancel"]');
    await expect.poll(file).not.toContain("late.png");
    await late.end();
    // While someone edits, a block's part of the picture has its words as text of the page, so Find shows a match
    // where it is: in the block, never in the whole picture, which is out of sight. Print still has the whole picture.
    await expect.poll(() => paper<string>(`r.querySelector(".blk .piece .words")?.textContent ?? ""`)).toBe("Thesis");
    await page.keyboard.press("ControlOrMeta+f");
    await page.keyboard.type("Thesis");
    const found = `[...(CSS.highlights.get("erga-find-current") || [])].map((m) => !!m.startContainer.parentElement.closest(".piece"))[0] ?? null`;
    await expect.poll(() => paper<boolean>(found)).toBe(true);
    await page.keyboard.press("Escape");
    await page.emulateMedia({ media: "print" });
    expect(await paper<string>(`getComputedStyle(r.querySelector(".master")).visibility`)).toBe("visible");
    await page.emulateMedia({ media: null });
    // Source: the whole file as text, at once where it stays: at each frame from the click on, the panes are never side
    // by side on their way, and the file's first line is where it ends. (The source came in from the side, then moved
    // to the middle: Pete, 2026-12-12.)
    await paper(
      `(window.__seen = [], (function go() { const c = r.querySelector(".srcp .code.full").getBoundingClientRect(); window.__seen.push([r.querySelector(".ts").classList.contains("split"), r.querySelector(".srcp").checkVisibility() ? Math.round(c.left) + "," + Math.round(c.top) : ""]); if (window.__seen.length < 600) requestAnimationFrame(go); })(), true)`
    );
    await click('.erga-choice[data-id="source"]');
    await expect.poll(() => paper<string>(`r.querySelector(".panes").dataset.mode`)).toBe("source");
    // (Some frames after it, until nothing in the paper moves any longer: as many as the panes took to move.)
    await paper(
      `new Promise((done) => { const n = window.__seen.length; (function wait() { window.__seen.length > n + 10 && !r.getAnimations().length ? done(true) : requestAnimationFrame(wait); })(); })`
    );
    const seen = await paper<[boolean, string][]>(`window.__seen.splice(0)`);
    expect(seen.filter(([split]) => split).length, "frames with the panes side by side").toBe(0);
    expect([...new Set(seen.map(([, at]) => at).filter(Boolean))], "where the source's first line was drawn").toHaveLength(1);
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
    // A longer paper (about 12 KB, which takes the engine a while), still in Source: an agent's edit shows in the page.
    // (After a change between Line by line and Source the page is typeset again as before: one that took a while waited
    // for the panes to rest, which they did only after the doors of Side by side.)
    const short = await file();
    // A name computed by Typst also goes through the frame for the file, even though prefetch cannot see it.
    expect((await runTool(s.root, "write", { document: id, path: "part.typ", content: "Included section" })).ok).toBe(true);
    // The paper also has rules for its pages (with a fill of its own), a page of its own, a body in two columns, a
    // figure that floats, a file that it includes by its plain name, and an equation and a table wider than the page.
    const wideParts = `$ ${Array.from({ length: 16 }, (_, i) => `x_${i} + y_${i}`).join(" + ")} $\n\n#table(columns: 9, ..range(27).map(i => [Cell #i words]))`;
    const long = `#set page(margin: 2cm, // one )\n  fill: rgb("#f4ecd8"), header: [Top words], numbering: "1")\n${short}\nWe set page(width: 10pt) here, see #link(<notes>)[the notes].\n\n${wideParts}\n\n#page[= Notes <notes>]\n\n#show: rest => columns(2, rest)\n\n#include ("part" + ".typ")\n\n#include "part.typ"\n\n#figure([A chart], caption: [It floats], placement: top)\n\n${Array.from({ length: 60 }, (_, i) => `== Part ${i}\n\n${"A line of words that the engine sets. ".repeat(5)}\n`).join("\n")}`;
    expect((await runTool(s.root, "write", { document: id, path: "main.typ", content: long })).ok).toBe(true);
    await expect.poll(() => paper<boolean>(`r.querySelector(".master svg").textContent.includes("Included section")`)).toBe(true);
    // The screen takes the page rules off as Typst reads them: prose that only looks like a rule stays, and a bracket
    // in a comment closes nothing. Its one column gives every block its own part of the picture, the floating figure
    // too, and a link to a later page goes to that page's place in the picture.
    const shown = await paper<{ text: string; bare: number; link: number; second: number }>(
      `(() => { const m = r.querySelector(".master svg"); return { text: m.textContent, bare: r.querySelectorAll(".blk:not(.rule) > .piece[hidden]").length, link: Number(m.querySelector("[data-go-y]").dataset.goY), second: Number(/translate\\(\\s*[-\\d.]+[ ,]+([-\\d.]+)/.exec(m.querySelectorAll("g.typst-page")[1].getAttribute("transform"))[1]) }; })()`
    );
    expect(shown.text).toContain("We set page(width: 10pt) here");
    expect(shown.text).not.toMatch(/Top words|numbering/);
    expect(shown.bare, "blocks with no part of the picture").toBe(0);
    expect(shown.link, "the link's place is on the second page").toBeGreaterThan(shown.second);
    // The paper's own fill is the screen's too, with Typst's ink on it, not the theme's. And a part wider than the
    // page keeps its width: its piece is as wide and scrolls sideways in its block; for a reader a piece of it lies
    // over its place in the picture, which is cut away there. What scrolls in past the page is on the page's fill.
    expect(
      await paper<object>(
        `(() => { const m = r.querySelector(".master svg"), p = [...r.querySelectorAll(".blk .piece.wide")]; return { fill: !!m.querySelector('path[fill="#f4ecd8"]'), ink: m.querySelector(".typst-text").getAttribute("fill"), pieces: p.map((e) => parseFloat(e.querySelector("svg").style.width) > 100 && getComputedStyle(e).overflowX == "auto" && e.style.background), lidded: r.querySelectorAll(".master .lidded").length, lids: r.querySelectorAll(".lids .piece.wide").length, cut: m.style.clipPath.startsWith("polygon(") }; })()`
      )
    ).toEqual({ fill: true, ink: "#000", pieces: ["rgb(244, 236, 216)", "rgb(244, 236, 216)"], lidded: 2, lids: 2, cut: true });
    // Pages: the paper's own pages as its PDF has them, with the header that the screen's page leaves out. Only the
    // sheets in sight, and a screen from it, hold their part of the picture. The bar counts the pages, and the words of the paper with the
    // file that it includes. A sheet is white in a dark theme too. The sheets take the paper's place, and are what the
    // document's zoom magnifies.
    await click('.erga-choice[data-id="pages"]');
    const sheets = () =>
      paper<{ n: number; held: number[]; top: boolean; count: string; ground: string; dark: boolean; paper: boolean; zoomed: string }>(
        `(() => { const s = [...r.querySelectorAll(".sheet")]; return { n: s.length, held: s.flatMap((e, i) => (e.firstChild ? [i] : [])), top: !!s[0]?.textContent.includes("Top words"), count: r.querySelector(".count").textContent, ground: s[0] ? getComputedStyle(s[0]).backgroundColor : "", dark: r.querySelector(".ts").classList.contains("dark"), paper: r.querySelector(".paper").checkVisibility(), zoomed: window.ergaColumn().map((e) => e.className).join() }; })()`
      );
    await page.emulateMedia({ colorScheme: "dark" });
    await expect.poll(sheets).toEqual({
      n: 6,
      held: [0, 1],
      top: true,
      count: "6 pages · 2,559 words",
      ground: "rgb(255, 255, 255)",
      dark: true,
      paper: false,
      zoomed: "sheets",
    });
    // Print from here is the flowing paper whole, as a reader's: no sheets, and no piece over a wide part.
    await page.emulateMedia({ media: "print" });
    expect(
      await paper<string[]>(
        `[".paper", ".sheets", ".lids"].map((q) => getComputedStyle(r.querySelector(q)).display).concat(getComputedStyle(r.querySelector(".master svg")).clipPath)`
      )
    ).toEqual(["block", "none", "none", "none"]);
    await page.emulateMedia({ media: null, colorScheme: null, reducedMotion: "reduce" });
    // A link to a place in the paper brings its page's sheet into sight (at once, for someone who wants no motion).
    await click(".sheet [data-go-page]");
    await expect
      .poll(() =>
        paper<boolean>(
          `(() => { const s = r.querySelectorAll(".sheet")[1]; return !!s.firstChild && s.getBoundingClientRect().top < innerHeight / 2; })()`
        )
      )
      .toBe(true);
    await page.emulateMedia({ reducedMotion: null });
    // (The file that the paper includes changes, and not the paper's own: its pages are counted again.)
    expect(
      (await runTool(s.root, "write", { document: id, path: "part.typ", content: "Revised section\n#colbreak()\n#colbreak()" })).ok
    ).toBe(true);
    await expect.poll(() => paper<boolean>(`r.querySelector(".master svg").textContent.includes("Revised section")`)).toBe(true);
    await expect.poll(() => paper<string>(`r.querySelector(".count").textContent`)).toBe("8 pages · 2,559 words");
    expect(
      (await runTool(s.root, "edit", { document: id, path: "main.typ", edits: [{ oldText: "== Part 59", newText: "== Last part" }] })).ok
    ).toBe(true);
    await expect.poll(() => paper<boolean>(`r.querySelector(".master svg").textContent.includes("Last part")`)).toBe(true);
    // The agent's edit is on the last sheet, which holds its part of the picture when it is in sight: the first has none then.
    await paper(`r.querySelector(".sheet:last-child").scrollIntoView()`);
    await expect
      .poll(() =>
        paper<boolean[]>(
          `(() => { const s = [...r.querySelectorAll(".sheet")]; return [!!s[0].firstChild, s.at(-1).textContent.includes("Last part")]; })()`
        )
      )
      .toEqual([false, true]);
    await click('.erga-choice[data-id="source"]');
    expect((await runTool(s.root, "write", { document: id, path: "main.typ", content: short })).ok).toBe(true);
    await expect.poll(() => paper<boolean>(`!r.querySelector(".master svg").textContent.includes("Last part")`)).toBe(true);
    // Export -> Download as PDF invokes window.ergaPdf() to download the real paginated Typst PDF; server-side
    // export_document -> GET /d/<id>/export.pdf runs the same hook in headless Chrome.
    await pressOn(page, "#btn-export");
    // (Named for what it does: the page's own PDF, a download.)
    await expect.poll(() => page.locator('#export-menu [data-export="pdf"] b').textContent()).toBe("Download as PDF");
    const [download] = await Promise.all([page.waitForEvent("download"), pressOn(page, '#export-menu [data-export="pdf"]')]);
    expect(download.suggestedFilename()).toBe("Thesis.pdf");
    expect(
      readFileSync(await download.path())
        .subarray(0, 5)
        .toString()
    ).toBe("%PDF-");
    const srvPdf = await exportPdfCheck(s, id);
    expect([srvPdf.status, srvPdf.contentType, srvPdf.filename, srvPdf.header, srvPdf.eof]).toEqual([
      200,
      "application/pdf",
      "Thesis.pdf",
      "%PDF-",
      true,
    ]);
    expect(srvPdf.pages).toBeGreaterThanOrEqual(1);
    expect(srvPdf.size).toBeGreaterThan(1000);
  });

  test("what Typst says is wrong shows where it is: a mark on its block and its words under the block's source, Erga's card of problems with a way to each, a stand-in for a picture that is not there, and the document hears it", async ({
    tab,
  }) => {
    const id = await idOf(address);
    const short = await file();
    await click('.erga-choice[data-id="line"]');
    await expect.poll(() => paper<string>(`r.querySelector(".panes").dataset.mode`)).toBe("line");
    /** Erga's card of problems: each alert's title and the line under it, from the top. */
    const card = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("#alerts .alert")].map((a) =>
          [".alert-title", ".alert-detail"].map((q) => a.querySelector(q)!.textContent)
        )
      );
    /** The blocks with a mark, and each mark's kind. */
    const marks = () =>
      paper<string[]>(`[...r.querySelectorAll(".blk")].flatMap((b, i) => (b.dataset.is ? [i + " " + b.dataset.is] : []))`);
    const message = () =>
      paper<string | null>(`(() => { const e = r.querySelector(".strip .err"); return e && !e.hidden ? e.textContent : null; })()`);
    // (What the viewer says to the document from here on.)
    await page.evaluate(() => {
      const w = window as unknown as { __said: string[]; __send: WebSocket["send"] };
      w.__said = [];
      w.__send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        w.__said.push(String(data));
        return w.__send.call(this, data);
      };
    });
    // An agent's paper, longer than the window: a paper size that Typst does not know (a rule that only the PDF
    // follows), a picture whose file is not there, and a typeface that is not there.
    const text = Array.from({ length: 16 }, (_, i) => `Paragraph ${i} of the paper, about as long as a line of it.`).join("\n\n");
    const broken = `#set page(paper: "a44")\n= Thesis\n\n${text}\n\n#figure(image("gone.svg"), caption: [Lost])\n\n#text(font: "Nope")[Odd] words.\n`;
    // (The paper's bar goes up over Erga's card when the page hears of it. It stops on its way here, under the card,
    // until the test's click below has had its first try: a slow machine's order.)
    await paper(
      `(window.__bar = { top: r.querySelector(".dock").getBoundingClientRect().top, go: false }, (function watch() { const d = r.querySelector(".dock"); if (window.__bar.go) return d.getAnimations().forEach((a) => a.play()); if (d.getBoundingClientRect().top < window.__bar.top - 30) d.getAnimations().forEach((a) => a.pause()); requestAnimationFrame(watch); })(), true)`
    );
    const asks = new Set<unknown>();
    page.context().on("request", (q) => void (q.url().endsWith("gone.svg") && asks.add(q)));
    page.context().on("requestfinished", (q) => void asks.delete(q));
    expect((await runTool(s.root, "write", { document: id, path: "main.typ", content: broken })).ok).toBe(true);
    // The rest of the paper is typeset, with a box that names the file. Erga's card has each problem with its line
    // and Typst's hint, the one that came last first (what the PDF alone would say); each block has its mark (the
    // warning's line is the file's own).
    await expect.poll(card).toEqual([
      [expect.stringMatching(/^Expected "a0", "a1", "a2", "a3" or one of \d+ more$/), "Editor · main.typ, line 1."],
      ["File not found", `Editor · main.typ, line 36. "gone.svg" is not in the paper's folder.`],
      ["Warning: unknown font family: nope", expect.stringMatching(/^Editor · main\.typ, line 38\. Put the typeface's files in/)],
    ]);
    expect(await paper<string>(`r.querySelector(".master svg").textContent`)).toMatch(/Missing: gone\.svg[^]*Odd words/);
    // (Each ask for the picture ends: the paper reads the "not found" to its end. "GET …/gone.png: no answer yet".)
    await expect.poll(() => asks.size).toBe(0);
    expect(await marks()).toEqual(["0 bad", "18 bad", "19 warn"]);
    // The viewer told the document of each error, for the agent that saved the file.
    const heard = await page.evaluate(() =>
      (window as unknown as { __said: string[] }).__said.filter((m) => m.includes('"problem"')).map((m) => JSON.parse(m))
    );
    expect(heard.map((m) => [m.kind, m.path, m.line, m.page])).toEqual([
      ["script", "main.typ", 36, "index.html"],
      ["script", "main.typ", 1, "index.html"],
    ]);
    // Show, on the card: the block opens with its problem's words under its source, in sight over the paper's bar,
    // which stays over the card. From Pages too, which has no source: the paper is line by line again.
    // (The click on the bar comes while the bar is under the card, where its first try lands on the card: the bar
    // goes on up, and the click follows it. Was a flaky failure: the click kept the place that the bar had left, "the
    // pointer is on the page at 638.9,739.0 didn't hold", in a gate's run on 2026-12-14: tests/e2e/helpers/press.ts.)
    const onCard = page.evaluate(
      () => new Promise((done) => document.querySelector("#alerts")!.addEventListener("mousemove", () => done(true), { once: true }))
    );
    await expect.poll(() => paper<boolean>(`r.querySelector(".dock").getAnimations().some((a) => a.playState == "paused")`)).toBe(true);
    const pages = click('.erga-choice[data-id="pages"]');
    await onCard;
    await paper(`(window.__bar.go = true)`);
    await pages;
    await pressOn(page, '#alerts .alert:nth-child(2) [data-action="show"]');
    await expect.poll(() => paper<string>(`r.querySelector(".panes").dataset.mode`)).toBe("line");
    await expect.poll(message).toBe(`File not found. "gone.svg" is not in the paper's folder.`);
    expect(await paper<string>(`r.querySelector(".blk.at").dataset.i`)).toBe("18");
    const under = async () => {
      const [words, dock] = [await onScreen(".strip .err"), await onScreen(".dock")];
      const top = await page.evaluate(() => document.querySelector("#alerts .alerts-card")!.getBoundingClientRect().top);
      return [words.y + words.height <= dock.y, dock.y + dock.height <= top];
    };
    await expect.poll(under).toEqual([true, true]);
    // The file comes, an agent's, after the paper asked for it: the paper has the picture at once, and neither the
    // card nor the block says any longer that it is missing.
    const picture = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10"/></svg>`;
    expect((await runTool(s.root, "write", { document: id, path: "gone.svg", content: picture })).ok).toBe(true);
    await expect
      .poll(async () => [(await card()).map((c) => c[1]), await message()])
      .toEqual([["Editor · main.typ, line 1.", expect.stringContaining("line 38. Put")], null]);
    expect(await paper<string>(`r.querySelector(".master svg").textContent`)).not.toContain("Missing");
    // The card closed, the person types another error in the block: the block says it after a pause, and no card
    // comes up over the typing. Out of the block, the card has it, and says that the page is the older one.
    await pressOn(page, "#alerts .alerts-close");
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("#foo");
    await expect.poll(message).toBe("Unknown variable: foo.");
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))));
    expect(await card()).toEqual([]);
    await page.keyboard.press("Escape");
    await expect
      .poll(card)
      .toEqual([["Unknown variable: foo", "Editor · main.typ, line 36. The page shows the last version that worked."]]);
    // "Fix with agent" takes the alert off the card, to the agent (whose panel opens: ⌘J closes it). The agent's
    // work leaves the error as it was, in its line: the card has it again. (An agent reads first: its file changes
    // the text that it saw, and a person's keys since then stay.)
    await pressOn(page, '#alerts .alert [data-action="fix"]');
    await expect.poll(card).toEqual([]);
    await page.keyboard.press("ControlOrMeta+j");
    expect((await runTool(s.root, "read", { document: id, path: "main.typ" })).ok).toBe(true);
    const left = broken.replace(/#figure.*/, "#foo").replace("Odd", "Even");
    expect((await runTool(s.root, "write", { document: id, path: "main.typ", content: left })).ok).toBe(true);
    await expect
      .poll(card)
      .toEqual([["Unknown variable: foo", "Editor · main.typ, line 36. The page shows the last version that worked."]]);
    // The agent's fix: the card goes, and the marks.
    expect((await runTool(s.root, "read", { document: id, path: "main.typ" })).ok).toBe(true);
    expect((await runTool(s.root, "write", { document: id, path: "main.typ", content: short })).ok).toBe(true);
    await expect.poll(async () => [await card(), await marks()]).toEqual([[], []]);
    // (Source again, as the next step found it.)
    await click('.erga-choice[data-id="source"]');
    await expect.poll(() => paper<string>(`r.querySelector(".panes").dataset.mode`)).toBe("source");
    // (The errors that the page said on purpose, and the file that is not there, are not the test's.)
    const meant = tab.errors.filter((e) => /main\.typ:\d+: |Failed to load resource/.test(e));
    tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !meant.includes(e)));
    await page.evaluate(() => {
      const w = window as unknown as { __send: WebSocket["send"] };
      WebSocket.prototype.send = w.__send;
    });
  });

  test("zoomed, the paper is only magnified, as a document is: the keys and the level's menu, its bar at its own size, a key at 150% in the block that was clicked, and the agent's panel beside it", async () => {
    // (Line by line again: one column in the window.)
    await click('.erga-choice[data-id="line"]');
    await expect.poll(() => paper<boolean>(`r.querySelector(".panes").dataset.mode == "line" && !r.querySelector(".ts.split")`)).toBe(true);
    await typeset();
    wideLayout = await laidOut();
    const before = { paper: await drawn(".paper"), bar: await drawn(".bar") };
    /**
     * At a level: the paper is that much larger around its middle, with the lines it had; its bar is where and as large
     * as it was (`was`: both at 100%).
     */
    const magnified = async (shown: string | null, k: number, was = before) => {
      await expect.poll(level).toBe(shown);
      // The bars have the level, the keys' row too (a phone's, at the window's bottom, its own size at each level).
      await expect
        .poll(() => paper<string[]>(`["dock", "keys"].map((c) => r.querySelector("." + c).style.getPropertyValue("--z"))`))
        .toEqual([k == 1 ? "" : String(k), k == 1 ? "" : String(k)]);
      await expect.poll(async () => (await drawn(".paper")).width).toBe(Math.round(was.paper.width * k));
      await expect.poll(() => drawn(".bar"), { message: `at ${shown}, the paper's bar` }).toEqual(was.bar);
      // (The page has heard the level, and with it what Erga's bars cover, which it takes at its next frame.)
      await paper(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
      expect(await laidOut(), `at ${shown}, the paper is not laid out or typeset again`).toEqual(wideLayout);
      // (While it fits in the window: in the middle. Wider: within the window's edges.)
      if (was.paper.width * k <= 1100 - 48)
        await expect
          .poll(async () => (await drawn(".paper")).middle, { message: `at ${shown}, the paper's middle` })
          .toBe(was.paper.middle);
    };
    // ⌘+ three times, with the keys in the page: 150%. A step styles only the bars again, and what the level moves: with
    // the level on the paper's root each element of the paper was styled again at each step, 587 of them here, and 0.4
    // s a step on a long paper ("zooming in and out of this doc is painfully slow": Pete, 2026-12-12).
    const dock = (z: string) =>
      `document.querySelector("[data-typeset]").shadowRoot.querySelector(".dock").style.getPropertyValue("--z") == "${z}"`;
    await cost("a zoom step on a paper", pageFrame(page)!, () => zoomKey("Equal"), dock("1.1"), { styled: 46, laidOut: 8 });
    for (let i = 0; i < 2; i++) await zoomKey("Equal");
    await magnified("150%", 1.5);
    // A click on the second block's picture, where the tab draws it now, puts the caret at that block's end: a key
    // there is in the file.
    await clickDrawn(".blk .piece", 1);
    await expect.poll(() => paper<number>(`[...r.querySelectorAll(".blk")].findIndex((b) => b.classList.contains("at"))`)).toBe(1);
    await page.keyboard.type(" Large.");
    await expect.poll(file).toContain("Now $x^2$ Large.\n");
    // The box with the caret is in the window, under Erga's bars and over the paper's.
    const box = await onScreen(".strip .ta");
    expect(box.y).toBeGreaterThan(56);
    expect(box.y + box.height).toBeLessThan(before.bar.bottom - 42);
    // The largest level: wider than the window, and still the same lines. (It was a phone's layout from here on.)
    await zoomKey("Equal");
    await zoomKey("Equal");
    await magnified("200%", 2);
    // A key there, with the caret in sight: the paper stays where it is across. (Erga's own editor found no caret in
    // the paper's box, took it for out of sight, and moved the paper to its left edge at each key.)
    const across = (await drawn(".paper")).middle;
    await page.keyboard.type("!");
    await expect.poll(file).toContain("Now $x^2$ Large.!\n");
    await expect.poll(() => paper<boolean>(`r.querySelector(".master svg").textContent.includes("Large.!")`)).toBe(true);
    expect((await drawn(".paper")).middle).toBe(across);
    // A key at the block's start, which is out of sight at the left: the paper comes across, with the caret in sight.
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.type(" ");
    await expect.poll(file).toContain("\n Write in Typst here");
    await expect
      .poll(async () => (await onScreen(".strip .mk")).x, { message: "the caret's mark, px from the window's left edge" })
      .toBeGreaterThanOrEqual(24);
    // The level's menu: 75%, then 125%. (⌘−: tests/e2e/viewer/zoom.e2e.ts. ⌘0's 100%: beside the panel, below.)
    await pressOn(page, "#btn-zoom");
    await pressOn(page, '#zoom-menu [data-level="0.75"]');
    await magnified("75%", 0.75);
    await pressOn(page, "#btn-zoom");
    await pressOn(page, '#zoom-menu [data-level="1.25"]');
    await magnified("125%", 1.25);
    // The agent's panel opens over the paper, which at 125% is wider than the part that the panel leaves clear: the
    // paper's left edge comes to that part's, with the gutter that a document keeps beside its text (28 px of that
    // part's 688), and the paper's bar to its middle.
    await pressOn(page, "#agent-fab");
    /** The part that the panel leaves clear, in px of the screen: its left edge and its middle. */
    const clear = async () => {
      const left = await page.evaluate(() => document.getElementById("agent")!.getBoundingClientRect().right + 16);
      return { left, middle: (left + 1100) / 2 };
    };
    await expect
      .poll(
        async () => {
          const part = await clear();
          return [Math.round((await onScreen(".paper")).x) - part.left, (await drawn(".bar")).middle - part.middle];
        },
        { message: "the panel opened at 125%: the paper's left edge and its bar's middle, from the clear part's" }
      )
      .toEqual([28, 0]);
    // At 100% the paper and its bar are in that part's middle. From there too the paper is only magnified, about
    // that middle.
    const { middle } = await clear();
    const beside = { paper: { ...before.paper, middle }, bar: { ...before.bar, middle } };
    await zoomKey("Digit0");
    await magnified("100%", 1, beside);
    // Fit: the paper as wide as the part that the panel leaves clear, less its gutter at each side (28 px of 688, 44 of
    // the window's 1100); again as the panel closes and opens; never typeset again. Then 100%.
    await pressOn(page, "#btn-zoom");
    await pressOn(page, '#zoom-menu [data-level="fit"]');
    await expect.poll(level).toBe("Fit");
    const fitEdges = async () => {
      const b = await onScreen(".paper");
      return [Math.round(b.x), Math.round(b.x + b.width)];
    };
    const part = Math.round((await clear()).left);
    await expect.poll(fitEdges, { message: "Fit beside the panel: the paper's edges" }).toEqual([part + 28, 1100 - 28]);
    await pressOn(page, "#agent-close");
    await expect.poll(fitEdges, { message: "Fit, the panel closed" }).toEqual([44, 1100 - 44]);
    await pressOn(page, "#agent-fab");
    await expect.poll(fitEdges, { message: "Fit, the panel open again" }).toEqual([part + 28, 1100 - 28]);
    expect(await laidOut(), "Fit: the paper is not laid out or typeset again").toEqual(wideLayout);
    await pressOn(page, "#btn-zoom");
    await pressOn(page, '#zoom-menu [data-level="1.25"]');
    await magnified("125%", 1.25, beside);
    // The panel closed: the paper is in the window's middle again. (125%: for the reader's step.)
    await pressOn(page, "#agent-close");
    await magnified("125%", 1.25);
    // Side by side, two panes fill the window, with no one column: the window is magnified as it is, from its left
    // edge, as any page that is not one column.
    await clickDrawn('.erga-choice[data-id="side"]');
    await expect
      .poll(() => drawn(".ts"), { message: "side by side at 125%, the paper's window" })
      .toEqual({ middle: Math.round((1100 * 1.25) / 2), width: 1100 * 1.25, bottom: 800 });
    // Each pane is the window's height and scrolls in itself, the source's beside the page's: the doors open on the way
    // to Side by side, as Line by line and Source take turns without them.
    await expect
      .poll(
        () =>
          paper<boolean[]>(
            `(() => { const a = r.querySelector(".srcp").getBoundingClientRect(), b = r.querySelector(".pagep").getBoundingClientRect(); return [r.querySelector(".ts").classList.contains("split"), Math.round(a.height) == innerHeight, Math.round(b.height) == innerHeight, Math.round(a.right) == Math.round(b.left)]; })()`
          ),
        { message: "side by side: split, the two panes the window's height, the source's beside the page's" }
      )
      .toEqual([true, true, true, true]);
  });

  test("a reader gets the typeset paper with no bottom bar (Export in the top bar and ⌘P download the Typst PDF), at the level it was left at; on a narrow window too it is only magnified", async ({
    tab,
  }) => {
    await openTab(tab, address);
    await typeset();
    await expect.poll(() => paper<boolean>(`r.querySelector(".bar").hidden`)).toBe(true);
    // ⌘P inside the frame also invokes window.ergaPdf() and downloads the Typst PDF.
    await click(".paper");
    const [dlKey] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("ControlOrMeta+p")]);
    expect(dlKey.suggestedFilename()).toBe("Thesis.pdf");
    expect(
      readFileSync(await dlKey.path())
        .subarray(0, 5)
        .toString()
    ).toBe("%PDF-");
    expect(await page.title()).toBe("Thesis");
    expect(await paper<boolean>(`r.querySelector(".master svg").textContent.includes("Thesis")`)).toBe(true);
    // The level is kept for the document: this load has it, with the paper laid out as at 100%.
    await expect.poll(level).toBe("125%");
    await expect.poll(async () => (await laidOut()).window).toBe(wideLayout.window);
    expect((await laidOut()).wide).toBe(true);
    await zoomKey("Digit0");
    await expect.poll(level).toBe("100%");
    // A narrow window: the paper is typeset for it one time. A level in keeps those lines. (Each step typeset it again.)
    await page.setViewportSize({ width: 390, height: 800 });
    await expect.poll(async () => (await laidOut()).wide).toBe(false);
    await expect.poll(async () => (await laidOut()).window).toBe(390);
    let narrow = await laidOut();
    await expect
      .poll(
        async () => (narrow = await laidOut()).picture != wideLayout.picture && !(await paper<boolean>(`!!r.querySelector(".paper.plain")`))
      )
      .toBe(true);
    const width = (await drawn(".paper")).width;
    await zoomKey("Equal");
    await zoomKey("Equal");
    await zoomKey("Equal");
    await expect.poll(level).toBe("150%");
    await expect.poll(async () => (await drawn(".paper")).width).toBe(Math.round(width * 1.5));
    expect(await laidOut()).toEqual(narrow);
    await zoomKey("Digit0");
    await expect.poll(level).toBe(null);
    // (At a frame's load the browser sometimes says again, with no new request, the 404 of the picture that was not there.)
    tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/status of 404/.test(e)));
  });
});
