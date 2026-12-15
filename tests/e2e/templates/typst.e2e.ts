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
// Find's match is not in its block while someone edits, or print has no picture. A click on a typeset word puts the
// caret at the block's end and not in that word. No spelling is checked in a block of words alone, or it is in one with
// math. Side by side, the wheel over one pane leaves the other where it was. The screen drops a paper's own fill or
// puts the theme's ink on it; an equation or a table wider than the page is cut or squeezed instead of scrolling in its
// place.
// Pages does not show the paper's pages as its PDF has them (the header, white in a dark theme), holds the picture of
// sheets far out of sight, misses an agent's edit or a changed file that the paper includes, or stays beside the paper;
// a link in a sheet goes nowhere, or print from Pages has the sheets; the
// bar's count of pages and words is wrong, or is not there when the pencil is taken up. An image dropped on the paper
// or pasted into it is no figure in its source, lands after another block than the one under the pointer, shows only
// when its upload ends, or stays after Undo or its upload's cancel. A click in Erga's file tree on a chapter of the paper or its bibliography opens a tab of the raw file and not the paper's
// editor, a key there is no edit of the chapter's file, or the paper beside it does not show it.
// In a window too short for three lines of each pane, both panes stay, or the key for the page takes the keyboard.
// A comment on a paper is not on its file (a person's on a block's source, an agent's on a quote), or Erga marks
// neither the source's words nor the block that shows none. Who may only comment sees no thread, or can pick nothing.
// (13.5 s until the journey on a plain server, 1.5 s, went to a file of its own, T10, as this file passed 48 KB, and
// the steps for a paper's files came, about 1 s, with the step for a click on the bar on its way over Erga's card,
// 0.3 s: 11 s alone, 2026-12-14. With the chapter's step, where the paper comes anew twice, 13 s, and over 14 s at
// three gates; the step went last in the zoom's test, where no step waits for the bar after it, and Fit's second
// close of the panel went: 11.7 s. The paper's helpers went to typst-paper.ts, as this file passed 48 KB again.
// What Typst says is wrong went to typst-problems.e2e.ts, T12, as this file ran over 14 s at the gates: 12 s here.
// With the step for the panes that scroll together, 0.7 s (0.5 s of it the wait for the doors of Side by side), 12.5 s;
// typst-problems.e2e.ts gave its spare 0.5 s. With the step for the short window, two changes of pane, 13 s alone;
// with the comments' steps (the second one loads the paper anew, for someone who may only comment), 13.7 s.)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, openCard } from "../documents/tree-rows";
import { ROOT } from "../helpers/env";
import { expect, journey, servers, test, type Page } from "../helpers/fixtures";
import { dragAt, onDisk, SIGN } from "../helpers/drops";
import { hold } from "../helpers/hold";
import { pointerOnPage, pressOn } from "../helpers/press";
import { cost } from "../helpers/cost";
import { idOf, runTool } from "../helpers/tools";
import { editorReady, ergaScripts, exportPdfCheck, inPage, newDoc, openTab, pageFrame } from "./templates";
import { paperIn } from "./typst-paper";

const s = await servers.main();

journey("the Typst template: a paper that Typst typesets in the browser", () => {
  let page: Page;
  let address = "";
  let file: () => Promise<string>;
  const { paper, typeset, click, bar, laidOut, onScreen, drawn, clickDrawn, level, zoomKey, commentBox } = paperIn(() => page);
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
    // A click on a block opens its source under it, with the caret in the word that the click was on (the block's
    // middle: the words before it on the page are the words before the caret). A key there is an edit of the file
    // itself, and a bracket or a dollar sign comes with its other half.
    const middle = `(() => { const b = r.querySelectorAll(".blk")[1], at = b.getBoundingClientRect(), t = b.querySelector(".words .tsel")?.firstChild, g = document.createRange(); for (let i = 0; i < (t?.length ?? 0); i++) { g.setStart(t, i); g.setEnd(t, i + 1); if (g.getBoundingClientRect().right > at.left + at.width / 2) return t.data.slice(0, i).split(" ").length; } return 0; })()`;
    await expect.poll(() => paper<number>(middle)).toBeGreaterThan(1);
    const word = await paper<number>(middle);
    await click(".blk", 1);
    await expect.poll(() => paper<string>(`r.querySelector(".strip .ta")?.value ?? ""`)).toMatch(/^Write in Typst here/);
    expect(
      await paper<number>(
        `(() => { const t = r.querySelector(".strip .ta"); return t.value.slice(0, t.selectionStart).split(" ").length; })()`
      )
    ).toBe(word);
    // (The browser checks the spelling in a block that is words alone: no longer with math in it.)
    const spelled = () => paper<boolean>(`r.querySelector(".strip .ta").spellcheck`);
    expect(await spelled()).toBe(true);
    await page.keyboard.press("ControlOrMeta+ArrowDown");
    const titlePiece = await pageFrame(page)!.locator(".piece svg").first().elementHandle();
    const titleText = await pageFrame(page)!.locator(".master .typst-text").first().elementHandle();
    await page.keyboard.type(" Now $x^2");
    await expect.poll(file).toContain("a new section. Now $x^2$\n");
    await expect.poll(spelled).toBe(false);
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
    // ⌘B puts the selection between two stars.
    await page.keyboard.press("Shift+ArrowLeft");
    await page.keyboard.press("ControlOrMeta+b");
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Backspace");
    await expect.poll(file).toContain("$x^2$Two\n*b*\n");
    // An agent's edit of the file shows in the open paper, with no reload. (It also takes the joined lines out again.)
    const edits = [
      { oldText: "Draft", newText: "Thesis" },
      { oldText: "$Two\n*b*", newText: "$" },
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
    // (The server's answer that it wants the bytes waits too: the figure is there before the bytes are asked for. A
    // slow answer was a flaky failure, "expected 0 to be 1": the bytes were looked for at once, in 3 gates' runs of
    // 2026-12-15.)
    const asks = await hold(page, { url: /\/api\/tools\/write/, method: "POST", body: '"blob"' });
    const text = await onScreen(".blk", 2);
    const over = await dragAt(page, { x: text.x + text.width / 2, y: text.y + text.height / 2 }, [onDisk("my chart.png")]);
    await expect
      .poll(async () => (await inPage<{ part: string }[]>(page, SIGN)).map((p) => p.part))
      .toEqual(["ghost", "chip Imagea figure after this block"]);
    await over.drop();
    await expect.poll(file).toContain(`Now $x^2$\n\n#figure(image("images/my chart.png"), caption: [])\n\n$ e^(i pi)`);
    await expect.poll(() => paper<number>(`r.querySelectorAll(".master svg image").length`)).toBe(1);
    await asks.end();
    await expect.poll(() => bytes.waiting()).toBe(1);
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
    // (The line of what runs is a button. The line that says for a moment that the image before it is uploaded is
    // none, and a press on it opened no card: a flaky "a press on … cancel didn't hold" at a gate of 2026-12-15.)
    await pressOn(page, "#alerts button.alerts-pill");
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
    // Comments are on the file's text (main.typ), and Erga draws them. A block's source, selected, and ⌘⌥M: the
    // comment goes in Erga's box, and its thread has Erga's highlight on those words. An agent's comment on words of
    // a block that shows no source: that block has a bar in its margin, which Erga highlights as it does text.
    const marked = () =>
      paper<string[]>(`["erga-comment-on", "erga-comment"].map((name) => [...(CSS.highlights.get(name) ?? [])].join("|"))`);
    const threads = async () =>
      (await runTool(s.root, "comments", { document: id })).result.threads.map(
        (t: { page: string; quote: string }) => `${t.page}: ${t.quote}`
      );
    await click(".strip .ta");
    await expect.poll(() => paper<string>(`r.activeElement?.value`)).toBe("= Thesis");
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+Alt+m");
    await commentBox();
    expect(await marked()).toEqual(["= Thesis", ""]);
    await page.keyboard.type("A better title?");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect.poll(threads).toEqual(["main.typ: = Thesis"]);
    const said = { document: id, action: "add", page: "main.typ", quote: "ask your agent", text: "Done." };
    expect((await runTool(s.root, "comment", said)).ok).toBe(true);
    await expect.poll(marked).toEqual(["= Thesis", "\u00a0"]);
    expect(await paper<string>(`[...r.querySelectorAll(".blk")].map((b) => !!b.querySelector(".note")).join()`)).toBe("false,true,false");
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
    // Each line has its number.
    const lines = (await file()).split("\n").map((_, i) => i + 1);
    expect(await paper<string>(`[...r.querySelectorAll(".code.full .n")].map((n) => n.dataset.n).join()`)).toBe(lines.join());
    // Both threads have their words marked in the source. Resolved, nothing is.
    await expect.poll(async () => (await marked()).join("|").split("|").filter(Boolean)).toEqual(["= Thesis", "ask your agent"]);
    for (const t of (await runTool(s.root, "comments", { document: id })).result.threads)
      await runTool(s.root, "comment", { document: id, action: "resolve", thread: t.id });
    await expect.poll(marked).toEqual(["", ""]);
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

  test("zoomed, the paper is only magnified, as a document is: the keys and the level's menu, its bar at its own size, a key at 150% in the block that was clicked, and the agent's panel beside it", async ({
    tab,
  }) => {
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
    // A click on the second block's picture, where the tab draws it now, puts the caret in that block: a key there
    // (at its end) is in the file.
    await clickDrawn(".blk .piece", 1);
    await expect.poll(() => paper<number>(`[...r.querySelectorAll(".blk")].findIndex((b) => b.classList.contains("at"))`)).toBe(1);
    await page.keyboard.press("ControlOrMeta+ArrowDown");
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
    // the window's 1100); again as the panel closes; never typeset again.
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
    expect(await laidOut(), "Fit: the paper is not laid out or typeset again").toEqual(wideLayout);
    // The panel closed: the paper is in the window's middle again. (125%: for the reader's step.)
    await pressOn(page, "#btn-zoom");
    await pressOn(page, '#zoom-menu [data-level="1.25"]');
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
    // A longer paper, an agent's: the wheel over the source takes the page with it, to the same block at its top
    // (a block's top is "past" 60 px under a pane's top here: within one block of what the paper itself counts).
    const was = await file();
    const more = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} of the paper.`).join("\n\n");
    const doc = await idOf(address);
    const put = (content: string) => runTool(s.root, "write", { document: doc, path: "main.typ", content });
    expect((await put(`${was}\n${more}\n`)).ok).toBe(true);
    // (The paper has it, and the panes are at rest: one that moves follows nothing.)
    await expect
      .poll(() =>
        paper<boolean>(
          `r.querySelector(".master svg").textContent.includes("Paragraph 39") && !r.querySelector(".srcp").getAnimations().length`
        )
      )
      .toBe(true);
    const wheel = async (pane: string, dy: number) => {
      const b = await onScreen(pane);
      await pointerOnPage(page, b.x + b.width / 2, b.y + b.height / 2);
      await page.mouse.wheel(0, dy);
    };
    await wheel(".srcp", 400);
    const tops = `[".srcp .sb", ".pagep .blk"].map((q) => { const top = r.querySelector(q.split(" ")[0] + " .scroll").getBoundingClientRect().top + 60; return Number([...r.querySelectorAll(q)].find((e) => e.getBoundingClientRect().bottom > top)?.dataset.i); })`;
    await expect
      .poll(async () => {
        const [source, shown] = await paper<number[]>(tops);
        return [source > 5, Math.abs(source - shown) <= 1];
      })
      .toEqual([true, true]);
    // The wheel over the page, to its end: the source is at its end too.
    await wheel(".pagep", 99999);
    const ends = `[".srcp", ".pagep"].map((q) => { const s = r.querySelector(q + " .scroll"); return s.scrollTop >= s.scrollHeight - s.clientHeight - 1; })`;
    await expect.poll(() => paper<boolean[]>(ends)).toEqual([true, true]);
    expect((await put(was)).ok).toBe(true);
    // (Last, at 125% and side by side: the paper comes anew for each file, and no step after it waits for its bar.)
    // A chapter, an agent's, which the paper includes: a click on its file in Erga's file tree opens no tab of the
    // file, and the paper's own editor has the chapter, beside the paper. A key there is an edit of the chapter's
    // file, which the paper shows. A click on main.typ in the tree: the paper's own file again, side by side as it was.
    const [id, short] = [await idOf(address), await file()];
    const chapter = async () => (await fetch(`${s.root}/d/${id}/doc/ch.typ`)).text();
    const has = (path: string, content: string) => runTool(s.root, "write", { document: id, path, content });
    const BIB = "@book{lee,\n  title = {Tides},\n}\n";
    // (Its bibliography's file opens there too, as plain text: an `@` in it is no reference of Typst's.)
    const made = [has("ch.typ", "Chapter one.\n"), has("refs.bib", BIB), has("main.typ", `${short}\n#include "ch.typ"\n`)];
    expect((await Promise.all(made)).map((r) => r.ok)).toEqual([true, true, true]);
    const editor = () =>
      paper<string>(
        `[r.querySelector(".fname").textContent, r.querySelector(".panes").dataset.mode, [...r.querySelectorAll(".piece .words")].map((e) => e.textContent).filter((t) => /Chapter/.test(t)) + ""].join("|")`
      );
    // (The chapter's page is on a phone, for the paper: a coarse pointer, and a narrow window while it is typed in.)
    await page.addInitScript(() => {
      const real = window.matchMedia.bind(window);
      window.matchMedia = (q) => real(q == "(pointer: coarse)" && location.hash.includes("file=ch.typ") ? "all" : q);
    });
    const circle = () => page.evaluate(`getComputedStyle(document.querySelector(".agent")).visibility`);
    for (const [path, shows] of [
      ["refs.bib", "refs.bib|side|Chapter one."],
      ["ch.typ", "ch.typ|side|Chapter one."],
      ["main.typ", "main.typ|side|Chapter two."],
    ]) {
      await openCard(page);
      await pressOn(page, `#pages .et-row[data-path="${path}"] .et-name`);
      await expect.poll(editor).toBe(shows);
      if (path == "refs.bib") {
        // (The paper beside it is typeset: the editor's text has its colours by now, if it has any.)
        expect(await paper<string>(`r.querySelector(".code.full .hl .sb").innerHTML.replace(/<i [^>]*><.i>/g, "")`)).toBe(BIB.trimEnd());
        // (And Typst's keys are not its keys: a dollar sign brings no second one.)
        await clickDrawn(".code.full .ta");
        await page.keyboard.press("ControlOrMeta+ArrowDown");
        await page.keyboard.type("$");
        await expect.poll(() => paper<string>(`r.querySelector(".code.full .ta").value`)).toBe(`${BIB}$`);
        continue;
      }
      if (path != "ch.typ") break;
      await clickDrawn(".code.full .ta");
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("Chapter two.");
      await expect.poll(async () => [await chapter(), await editor()]).toEqual(["Chapter two.", "ch.typ|side|Chapter two."]);
      // On a phone, Side by side too: the paper's row of keys shows, and Erga's round agent button is not over it.
      const size = page.viewportSize()!;
      await page.setViewportSize({ width: 390, height: 844 });
      await expect.poll(() => paper<boolean>(`r.querySelector(".ts").classList.contains("tall")`)).toBe(true);
      const flip = () => paper<boolean>(`r.querySelector('.keys [data-extra="1"]').getBoundingClientRect().height > 0`);
      expect([await paper<boolean>(`r.querySelector(".ts").classList.contains("kbon")`), await circle(), await flip()]).toEqual([
        true,
        "hidden",
        false,
      ]);
      // A window with no room for three lines of each pane (a small phone's keyboard is up): the source alone, and
      // the row has a key that shows the page in its place. The source keeps the keys.
      const parts = () =>
        paper<string>(
          `[".srcp", ".pagep"].map((s) => r.querySelector(s).getBoundingClientRect().height > 1) + " " + r.activeElement?.className`
        );
      await page.setViewportSize({ width: 390, height: 260 });
      await expect.poll(parts).toBe("true,false ta");
      await clickDrawn('.keys [data-extra="1"]');
      await expect.poll(parts).toBe("false,true ta");
      await page.setViewportSize(size);
    }
    expect([page.context().pages().length, (await has("main.typ", short)).ok]).toEqual([1, true]);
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
    // Someone who may comment and not edit sees no source to select. A click on the paper picks the block under it:
    // ⌘⌥M is then a comment on that block's source, and its bar stands beside the block's part of the picture.
    const doc = await idOf(address),
      bo = `bo${crypto.randomUUID().slice(0, 8)}`;
    expect((await runTool(s.root, "share_document", { document: doc, login: bo, role: "commenter" })).error).toBeUndefined();
    await page.goto(`${address}?user=${bo}`);
    await typeset();
    await expect.poll(() => inPage<boolean>(page, `!!document.querySelector("erga-comments")`)).toBe(true);
    await click(".paper");
    await expect.poll(() => paper<boolean>(`r.querySelector(".pick").checkVisibility()`)).toBe(true);
    await page.keyboard.press("ControlOrMeta+Alt+m");
    await commentBox();
    await page.keyboard.type("Is this so?");
    await page.keyboard.press("ControlOrMeta+Enter");
    const threads = async () =>
      (await runTool(s.root, "comments", { document: doc })).result.threads.map((t: { page: string; quote: string }) => [t.page, t.quote]);
    await expect.poll(async () => (await threads()).length).toBe(1);
    // (The thread's words are one whole block of the file.)
    const [[where, quote]] = await threads();
    expect([where, quote.length > 1, `\n${await file()}\n`.includes(`\n${quote}\n`)]).toEqual(["main.typ", true, true]);
    const bars = `[r.querySelectorAll(".notes .note").length, [...(CSS.highlights.get("erga-comment-on") ?? [])].join("|"), r.querySelector(".pick").hidden].join()`;
    await expect.poll(() => paper<string>(bars)).toBe("1,\u00a0,true");
  });
});
