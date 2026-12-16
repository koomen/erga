// A dropped or pasted file shows at once, moves no text, and says why when it fails, with a way to fix it; an agent's
// file on its way shows as a box of its size; a dropped picture's description changes in its box (split from steady.e2e.ts, beside it).
//
// One journey, one page in a folder.
//
// E7, budget 6 s (tests/e2e/budget.ts). The risk it covers: A dropped or pasted file shows late, moves the text, or
// fails with no fix; an agent's file on its way shows no box of its size; a picture's description box saves on Esc, or
// loses the Enter.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, journey, servers, test, type Tab } from "../helpers/fixtures";
import { F, TIMESCALE, type Editor } from "../helpers/editor";
import { dragAt, dragTo, folderOnDisk, onDisk, SIGN } from "../helpers/drops";
import { hold } from "../helpers/hold";
import { pressOn } from "../helpers/press";
import { newToken } from "../helpers/new-token";
import { runTool } from "../helpers/tools";
import {
  CENTRED,
  clickBadge,
  DRAWN_PAGE,
  drag,
  drop,
  dropSign,
  images,
  IMG,
  openDropPage,
  pageStill,
  pasteFiles,
  pendingParts,
  png,
  takesDrop,
  UPLOAD,
} from "./steady-helpers";

const s = await servers.main();

journey("files dropped and pasted on a page in a folder", () => {
  let ed: Editor;
  let id: string;
  let address: string;
  let files: () => Promise<string[]>;
  let loaded: number;
  const LOADED = { loaded: true };
  /**
   * The browser logs an error for each file that an element asked for before its bytes were there (and for each write
   * the server refused): the only errors this page may have.
   */
  const expected = (tab: Tab) => tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/Failed to load resource/.test(e)));
  /** Where the last paragraph is on the page: it moves when the text above it does. */
  const tail = () => ed.frame<number>(`Math.round(${F}.querySelector("p.tail").getBoundingClientRect().top + scrollY)`);
  /** Holds the bytes of the uploads back, in the tab (the write that names them goes), until `go`. */
  const held = async () => {
    const bytes = await hold(ed.page, { url: /\/api\/blobs\//, method: "PUT" });
    return () => bytes.end();
  };

  test("a dragged image shows a line between two blocks and moves no text; dropped, it is on the page at once at its final size, and nothing moves when its bytes come; another tab shows a box of its size meanwhile", async ({
    tab,
  }) => {
    // A folder has an image's name, and a file has another's: the steps below meet both.
    ({ ed, id, address, files } = await openDropPage(tab, s, {
      "images/clash.png/a.txt": "x",
      "images/dot.png": "old",
      "drawn.html": DRAWN_PAGE,
    })); // page load 1
    loaded = await ed.frame<number>(`performance.timeOrigin`);
    const go = await held();
    const before = await tail();
    const over = await drag(ed, "p.lede", 6, [onDisk("pin.png")], "bottom");
    // During the drag: where it lands and what it will be; the text stays where it is (before: a gap of 144 px opened).
    expect(over.sign).toEqual(["line", "chip Imageas wide as the text"]);
    expect(await tail()).toBe(before);
    await over.drop();
    // At the drop: the image, 200 by 150 px as its file is, with how far its bytes are on it. (Before: a small copy,
    // and the image only when the upload ended, which moved the text below it then.)
    const pin = { src: "../images/pin.png", alt: "pin.png", size: "200x150" };
    await expect.poll(() => images(ed), UPLOAD).toEqual([{ ...pin, loaded: false }]);
    await expect.poll(() => pendingParts(ed)).toEqual(["ph", expect.stringMatching(/^badge \d+%.*×$/)]);
    expect(await dropSign(ed)).toEqual([]);
    const moved = await tail();
    expect(moved).toBeGreaterThan(before + 150);
    expect(await ed.source()).toContain(`ship them.</p>\n  ${CENTRED("../images/pin.png")}\n  <p`);
    // Someone else with the document open: a box of the image's size, and whose file it is. No problem is said of it.
    const other = await tab.page.context().newPage(); // page load 2
    await other.goto(`${s.root}${address}/blog/post?edit`);
    // (A tab draws only while it is in front.)
    await other.bringToFront();
    const inOther = <T>(js: string) =>
      Promise.all(other.frames().map((f) => (f == other.mainFrame() ? null : f.evaluate<T>(js).catch(() => null)))).then(
        (all) => all.find((x) => x != null) ?? null
      );
    const there = () =>
      inOther<string[]>(
        `window.ergaFrame && [...(document.querySelector("erga-pending")?.shadowRoot?.querySelectorAll(".c > *:not([hidden])") ?? [])].map((x) => (x.className + " " + x.textContent).trim())`
      );
    await expect.poll(there, UPLOAD).toEqual(["ph wait", expect.stringMatching(/^badge plain 0%pin\.png · from \S/)]);
    const image = `window.ergaFrame && [...document.querySelectorAll("body img")].map((i) => [i.clientWidth, i.clientHeight, i.naturalWidth].join(" ")).join()`;
    expect(await inOther<string>(image)).toBe("200 150 0");
    expect(await other.evaluate(() => document.getElementById("alerts")!.dataset.view ?? "none")).toBe("none");
    await go();
    // The bytes are there: the image shows them, in both tabs, with no page loaded again; nothing moved.
    await expect.poll(() => images(ed), UPLOAD).toEqual([{ ...pin, ...LOADED }]);
    await expect.poll(() => pendingParts(ed)).toEqual([]);
    // And it shows its own picture: nothing stands in for it any more (the page's style for an image on its way).
    const SHOWN = `[...document.querySelectorAll("body img")].map((i) => getComputedStyle(i).content).join()`;
    await expect.poll(() => ed.frame<string>(SHOWN)).toBe("normal");
    await expect.poll(there).toEqual([]);
    await expect.poll(() => inOther<string>(image)).toBe("200 150 200");
    await expect.poll(() => inOther<string>(`window.ergaFrame && ${SHOWN}`)).toBe("normal");
    await other.close();
    await tab.page.bringToFront();
    expect(await tail()).toBe(moved);
    expect(await files()).toEqual(expect.arrayContaining(["images/pin.png"]));
    expected(tab);
  });

  test("a click on the dropped picture offers Edit description; Enter opens its box on the file's name, Enter saves, Esc closes with no change and Esc again gives the keys back after it; a press elsewhere saves the field; Undo takes each description back", async () => {
    const pinTag = () => ed.source().then((s) => s.match(/<img[^>]*pin\.png[^>]*>/)?.[0] ?? "");
    const shown = () =>
      ed.controls<string>(
        `[...C.querySelectorAll("#pic:not([hidden]) > :not([hidden])")].map((e) => e.id || e.dataset.pic).join() + "|" + (C.activeElement?.id || C.activeElement?.dataset.pic || "")`
      );
    const alt = () =>
      ed.controls<string>(
        `C.getElementById("pic-alt").value + "|" + C.getElementById("pic-alt").selectionStart + "-" + C.getElementById("pic-alt").selectionEnd`
      );
    const at = await ed.rectOf('img[src="../images/pin.png"]', 0.5);
    await ed.click(at.x, at.y);
    await expect.poll(shown).toBe("edit,delete|edit");
    await ed.page.keyboard.press("Enter");
    await expect.poll(shown).toBe("pic-field|pic-alt");
    // The file's name, all of it selected: the first letter replaces it.
    expect(await alt()).toBe("pin.png|0-7");
    await ed.page.keyboard.type('A "red" pin & <b>');
    await ed.page.keyboard.press("Enter");
    await expect.poll(pinTag).toBe(IMG("../images/pin.png").replace('alt="pin.png"', 'alt="A &quot;red&quot; pin &amp; &lt;b&gt;"'));
    expect(await shown()).toBe("edit,delete|edit");
    // Esc: no change, back to the button; Esc again: the box goes, and the keys are in the text after the picture.
    await ed.clickIn("erga-controls", "#pic [data-pic=edit]");
    await expect.poll(shown).toBe("pic-field|pic-alt");
    await ed.page.keyboard.type("Nothing");
    await ed.page.keyboard.press("Escape");
    await expect.poll(shown).toBe("edit,delete|edit");
    await ed.page.keyboard.press("Escape");
    await expect.poll(shown).toBe("|");
    expect(await ed.visible()).toMatch(/▣\|/);
    expect(await pinTag()).toContain('alt="A &quot;red&quot; pin');
    // A press on the text closes the box, and saves its field, as the link bar does.
    await ed.click(at.x, at.y);
    await ed.page.keyboard.press("Enter");
    await ed.page.keyboard.type("Pin");
    await ed.clickEnd("p.lede");
    await expect.poll(shown).toBe("|");
    await expect.poll(pinTag).toContain('alt="Pin"');
    await ed.click(at.x, at.y);
    await expect.poll(shown).toBe("edit,delete|edit");
    await ed.clickEnd("p.lede");
    await expect.poll(shown).toBe("|");
    await ed.press("ControlOrMeta+z");
    await ed.press("ControlOrMeta+z");
    await expect.poll(pinTag).toBe(IMG("../images/pin.png"));
    expect(await images(ed)).toEqual([expect.objectContaining({ src: "../images/pin.png", alt: "pin.png" })]);
    // Delete on the box: the picture goes, and the box with it; Undo brings it back, in one step.
    const before = await ed.source();
    await ed.click(at.x, at.y);
    await expect.poll(shown).toBe("edit,delete|edit");
    await ed.clickIn("erga-controls", "#pic [data-pic=delete]");
    await expect.poll(pinTag).toBe("");
    expect(await shown()).toBe("|");
    // The keys are in the text, where the picture was.
    await ed.page.keyboard.type("X");
    await expect.poll(() => ed.source()).toBe(before.replace(/<img[^>]*pin\.png[^>]*>/, "X"));
    await ed.press("ControlOrMeta+z");
    await ed.press("ControlOrMeta+z");
    await expect.poll(() => ed.source()).toBe(before);
  });

  test("a dragged file that isn't an image shows a caret in the line, and goes into files/ as a link there with its name; a folder's files go in, each in the folder", async ({
    tab,
  }) => {
    const over = await drag(ed, "p.lede", 6, [onDisk("notes.txt")]);
    expect(over.sign).toEqual(["bar", "chip Link to the filein this line"]);
    await over.drop();
    await expect.poll(() => ed.source(), UPLOAD).toContain(`<p class="lede">Build <a href="../files/notes.txt">notes.txt</a><em>cool</em>`);
    // The link opens the file.
    await expect
      .poll(() => ed.frame<string>(`fetch(${F}.querySelector('a[href="../files/notes.txt"]').href).then((r) => r.text())`), UPLOAD)
      .toContain("some notes");
    // A folder (before: "the server didn't answer"): its image and its other file, in order, under its name.
    // (Not at the line's start: the agent's button is over the window's corner there, and takes no drop.)
    await drop(ed, "p.tail", 13, [folderOnDisk("brand", ["logo.png", "terms.txt"])]);
    await expect
      .poll(() => ed.source(), UPLOAD)
      .toContain(`<p class="tail">We came down ${IMG("../images/brand/logo.png")}<a href="../files/brand/terms.txt">terms.txt</a>before`);
    await expect.poll(files, UPLOAD).toEqual(expect.arrayContaining(["files/notes.txt", "images/brand/logo.png", "files/brand/terms.txt"]));
    expected(tab);
  });

  test("images go before or after the paragraph under the pointer, in order, each a paragraph of its own; on an empty line, into it; a name that is taken gets -2; an upload that ends in its quiet second shows no alert", async ({
    tab,
  }) => {
    // The step before leaves no line: its upload that took over a second says "2 files uploaded" for DONE_MS after it
    // ends (the gate's runs of 2026-12-15 met that line at this step's last check, in a step of 0.5 s). And the quiet
    // second, ten times as long: these uploads end in it also on a loaded machine.
    await expect.poll(async () => (await ed.alerts()).view).toBe("none");
    await ed.eval(`window.__ergaTimescale = 10`);
    await drop(ed, "p.lede", 4, [onDisk("start.png")], "top");
    await expect.poll(() => ed.source(), UPLOAD).toContain(`${CENTRED("../images/start.png")}\n  <p class="lede">Build`);
    await drop(ed, "p.empty", 0, [onDisk("empty.png")]);
    await expect.poll(() => ed.source(), UPLOAD).toContain(`<p class="empty">${IMG("../images/empty.png")}</p>`);
    // A file of that name is there already: the new one gets the next name.
    await drop(ed, "h1", 3, [onDisk("dot.png"), onDisk("two.png")], "bottom");
    await expect
      .poll(async () => (await images(ed)).filter((i) => /dot|two/.test(i.src)), UPLOAD)
      .toEqual([
        { src: "../images/dot-2.png", alt: "dot-2.png", size: "200x150", ...LOADED },
        { src: "../images/two.png", alt: "two.png", size: "200x150", ...LOADED },
      ]);
    expect((await ed.alerts()).view).toBe("none");
    await ed.eval(`delete window.__ergaTimescale`);
    expect(await ed.source()).toContain(`Launch notes</h1>\n  ${CENTRED("../images/dot-2.png")}\n  ${CENTRED("../images/two.png")}\n  <p`);
    expect(await files()).toEqual(expect.arrayContaining(["images/dot.png", "images/dot-2.png", "images/two.png", "images/empty.png"]));
    expected(tab);
  });

  // Pete's bug: a drop on the top half of the first block in view put the image before it, and the browser kept that
  // block in its place: the page moved up by the image's height, and the image went out of sight above.
  test("an image dropped on the first block in view goes in where the pointer is, and the page does not scroll", async ({ tab }) => {
    await tab.page.setViewportSize({ width: 1100, height: 400 });
    /** The page's scroll, and where the lede and the image named top.png are in the window. */
    const view = () =>
      ed.frame<{ y: number; lede: number; image?: number }>(
        `({ y: Math.round(scrollY), lede: Math.round(${F}.querySelector("p.lede").getBoundingClientRect().top), image: ${F}.querySelector('img[alt="top.png"]')?.getBoundingClientRect().top })`
      );
    await ed.frame(`${F}.querySelector("p.lede").scrollIntoView({ block: "start" }), true`);
    const was = await view();
    expect(was.y).toBeGreaterThan(0);
    await takesDrop(ed);
    await (await dragTo(ed.page, { x: 300, y: was.lede + 3 }, [onDisk("top.png")])).drop();
    // (Before the fix: the page scrolled down by the image's height, and the image was above the window.)
    await expect
      .poll(async () => view().then((v) => ({ y: v.y, image: Math.round(v.image ?? 0) })), UPLOAD)
      .toEqual({ y: was.y, image: was.lede });
    // Its first load's 404 (its bytes were not there yet) comes after its place: the gate's run of 2026-12-15 23:33Z logged it
    // after this step had let its errors go.
    await expect.poll(async () => (await images(ed)).find((i) => i.alt == "top.png")?.loaded, UPLOAD).toBe(true);
    await tab.page.setViewportSize({ width: 1100, height: 800 });
    expected(tab);
  });

  test("a pasted screenshot goes in at the caret, no wider than the text", async ({ tab }) => {
    const at = await ed.charAt("p.lede", 3);
    await ed.click(at.x, at.y);
    await pasteFiles(ed, png("image.png"));
    await expect
      .poll(async () => (await images(ed)).find((i) => i.alt == "image.png"), UPLOAD)
      .toEqual({ src: "../images/image.png", alt: "image.png", size: "40x30", ...LOADED });
    expect(await ed.source()).toMatch(
      /<p class="lede">Bu[a-z]*<img style="max-width: 100%; height: auto" src="\.\.\/images\/image.png" width="40" height="30" alt="image.png">[a-z]* <a /
    );
    expected(tab);
  });

  test("a file over the limit is refused at the drop, before a byte goes, on the file and in the card; the page's own button only opens the card; the card's Raise the limit sends it", async ({
    tab,
  }) => {
    await runTool(s.root, "set_setting", { key: "max_file_mb", value: 1 });
    const sent: string[] = [];
    const watch = (r: { method(): string; url(): string }) => void (r.method() == "PUT" && sent.push(r.url()));
    ed.page.on("request", watch);
    await drop(ed, "p.tail", 13, [onDisk("film.mov", 1_200_000)]);
    const problem = {
      title: "“film.mov” is too large",
      count: "",
      detail: "Upload · it has 1.2 MB. The limit here is 1 MB.",
      rows: [],
      buttons: ["Raise the limit to 50 MB", "Remove"],
    };
    await expect.poll(async () => (await ed.alerts()).alerts).toEqual([problem]);
    await expect
      .poll(() => pendingParts(ed))
      .toEqual([
        "ph link error small",
        "badge error Too large. film.mov has 1.2 MB. The limit here is 1 MB.Raise the limit to 50 MBRemove",
      ]);
    expect(sent).toEqual([]);
    // Closed, the problem stays on the file. Its button there asks for the card: a page's script can't raise a limit.
    await pressOn(ed.page, "#alerts .alerts-close");
    expect((await ed.alerts()).view).toBe("none");
    await clickBadge(ed, "raise");
    await expect.poll(async () => (await ed.alerts()).alerts).toEqual([problem]);
    expect((await runTool(s.root, "settings")).result.settings.find((x: { key: string }) => x.key == "max_file_mb").value).toBe(1);
    await pressOn(ed.page, '#alerts [data-action="raise"]');
    await expect.poll(files, UPLOAD).toEqual(expect.arrayContaining(["files/film.mov"]));
    await expect.poll(() => pendingParts(ed)).toEqual([]);
    expect(sent.length).toBe(1);
    ed.page.off("request", watch);
    await runTool(s.root, "set_setting", { key: "max_file_mb", reset: true });
    expected(tab);
  });

  test("a file the server refuses says why on the file and in the card; Remove takes its element out of the text", async ({ tab }) => {
    // A folder has the image's name.
    const before = await ed.source();
    await drop(ed, "h1", 3, [onDisk("clash.png")], "top");
    const why = "There's a folder at images/clash.png: a file can't take its place.";
    await expect
      .poll(async () => (await ed.alerts()).alerts)
      .toEqual([{ title: "“clash.png” was not added", count: "", detail: `Upload · ${why}`, rows: [], buttons: ["Remove"] }]);
    await expect.poll(() => pendingParts(ed)).toEqual(["ph error", `badge error Not added. ${why}Remove`]);
    await pressOn(ed.page, '#alerts [data-action="remove"]');
    await expect.poll(() => ed.source()).toBe(before);
    await expect.poll(async () => [(await ed.alerts()).view, await pendingParts(ed)]).toEqual(["none", []]);
    // (The folder that has its name stays.)
    expect(await files()).toEqual(expect.arrayContaining(["images/clash.png/a.txt"]));
    expected(tab);
  });

  test("the server fails the first of two images dropped one after the other: the second goes in, and the first says in plain words that its upload failed; Try again sends it", async ({
    tab,
  }) => {
    // Pete, 2026-11-26: the server's file store failed for a second, the editor's three tries came in 0.9 s, and the
    // card said "The tool failed: head: We encountered an internal error. Please try again. (10001)".
    await ed.eval(`window.__ergaTimescale = ${TIMESCALE}`);
    const writes = await hold(ed.page, { url: /\/api\/tools\/write$/, method: "POST", body: "first.png" });
    const fault = { ok: false, error: "The tool failed: head: We encountered an internal error. Please try again. (10001)" };
    await drop(ed, "p.tail", 13, [onDisk("first.png")], "top");
    await drop(ed, "p.tail", 13, [onDisk("second.png")], "top");
    // Its three tries, each after a pause: the file says that it tries again meanwhile.
    await writes.answer(500, fault);
    await expect.poll(() => pendingParts(ed)).toEqual(expect.arrayContaining([expect.stringMatching(/^badge .*trying again/)]));
    await writes.answer(500, fault);
    await writes.answer(500, fault);
    await expect
      .poll(async () => (await ed.alerts()).alerts)
      .toEqual([
        {
          title: "“first.png” was not uploaded",
          count: "",
          detail: "Upload · the server failed. You can try again.",
          rows: [],
          buttons: ["Try again", "Remove"],
        },
      ]);
    expect(await pendingParts(ed)).toEqual(["ph error", "badge error Not uploaded. The server failed. You can try again.Try againRemove"]);
    await expect.poll(async () => (await images(ed)).find((i) => /second/.test(i.src)), UPLOAD).toMatchObject(LOADED);
    await writes.end();
    await pressOn(ed.page, '#alerts [data-action="retry"]');
    await expect.poll(async () => (await images(ed)).find((i) => /first/.test(i.src)), UPLOAD).toMatchObject(LOADED);
    await expect.poll(async () => [(await ed.alerts()).view, await pendingParts(ed)]).toEqual(["none", []]);
    await ed.eval(`delete window.__ergaTimescale`);
    expected(tab);
  });

  test("a slow upload shows as one line after a second, with what is left; × on the image stops it and takes the image out; so does Undo", async ({
    tab,
  }) => {
    // (The alerts' times, five times as fast: the quiet second.)
    await ed.eval(`window.__ergaTimescale = 0.2`);
    const before = await ed.source();
    const go = await held();
    await drop(ed, "p.tail", 13, [onDisk("slow.png")], "top");
    await expect.poll(async () => (await ed.alerts()).head).toBe("slow.png");
    await pressOn(ed.page, "#alerts .alerts-pill");
    // (Polled: the row says "waiting" until the server answers the write, after the quiet second on a busy machine:
    // 2026-12-10 11:28Z, 2026-12-14 03:33Z.)
    await expect
      .poll(async () => (await ed.alerts()).alerts)
      .toEqual([
        {
          title: "Uploading slow.png",
          count: "",
          detail: "Upload · by you",
          rows: [expect.stringMatching(/^running slow\.png: 1 KB/)],
          buttons: ["×"],
        },
      ]);
    await clickBadge(ed, "cancel");
    await expect.poll(() => ed.source()).toBe(before);
    await expect.poll(async () => [(await ed.alerts()).view, await pendingParts(ed)]).toEqual(["none", []]);
    // Undo, after another drop. (The server takes the file's write back when the test lets it.)
    const back = await hold(ed.page, { url: /\/api\/tools\/rm$/, method: "POST", body: "undone.png" });
    await drop(ed, "p.tail", 13, [onDisk("undone.png")], "top");
    await expect.poll(() => ed.source()).toContain("images/undone.png");
    await ed.page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => ed.source()).toBe(before);
    await expect.poll(() => pendingParts(ed)).toEqual([]);
    // The file tree shows what the server says: the file is on its way while its write waits there, and no more once
    // the write is taken back. (Before: a write that Undo came before waited on for 15 minutes. And the tree did not
    // hear the server's word: it showed what its last reading met, by chance the file that was taken back.)
    await expect.poll(() => back.waiting()).toBe(1);
    const onItsWay = () =>
      ed.page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".et-row.pending")].map((r) => r.dataset.path));
    await expect.poll(onItsWay).toContain("images/undone.png");
    await back.end();
    await go();
    expect(await files()).not.toEqual(expect.arrayContaining(["images/slow.png"]));
    expect(await files()).not.toEqual(expect.arrayContaining(["images/undone.png"]));
    await expect.poll(onItsWay).toEqual([]);
    await ed.eval(`delete window.__ergaTimescale`);
    expected(tab);
  });

  test("the page did not load again for the new files; after a reload, every image is there", async ({ tab }) => {
    // (The shell makes the page afresh for a stylesheet or a script that changes, not for a file.)
    expect(await ed.frame<number>(`performance.timeOrigin`)).toBe(loaded);
    const before = await images(ed);
    expect(before.length).toBe(10);
    await ed.page.reload(); // page load 3
    await ed.loaded();
    await expect.poll(() => images(ed), UPLOAD).toEqual(before);
    expected(tab);
  });

  test("a page with no text to edit has no place for a file: the sign says that it goes to the document's files; dropped, it is there, and a problem offers the agent and its address", async ({
    tab,
  }) => {
    // (Before: no sign, no file, no message.)
    await ed.page.goto(`${s.root}${address}/drawn?edit`); // page load 4
    await takesDrop(ed);
    const over = await dragTo(ed.page, { x: 500, y: 300 }, [onDisk("lost.png")]);
    expect((await ed.frame<{ part: string }[]>(SIGN)).map((x) => x.part)).toEqual([
      "into",
      "chip To this document’s filesthis page has no place for it",
    ]);
    await over.drop();
    await expect
      .poll(async () => (await ed.alerts()).alerts)
      .toEqual([
        {
          title: "“lost.png” has no place on this page",
          count: "",
          detail: "Upload · it is in this document’s files: images/lost.png",
          rows: [],
          buttons: [expect.stringMatching(/^Ask the agent to place it/), "Copy its address"],
        },
      ]);
    await expect.poll(files, UPLOAD).toEqual(expect.arrayContaining(["images/lost.png"]));
    expect(await ed.frame<number>(`document.querySelectorAll("img").length`)).toBe(0);
    expected(tab);
  });

  test("an agent's file on its way: a box of its size on the page with the agent's name, and its line in the alerts; when its bytes come, the image shows them", async ({
    tab,
  }) => {
    // (On the drawn page, where the step before left the tab: its problem is closed first.)
    await pressOn(ed.page, "#alerts .alerts-close");
    // (The alerts' times, ten times as fast, from here to the journey's end: the quiet second, and how long a line
    // that is done stays.)
    await ed.eval(`window.__ergaTimescale = ${TIMESCALE}`);
    const { token } = await newToken(s.root, { label: "An agent", scope: "documents" });
    const bytes = readFileSync(onDisk("chart.png"));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const agent = (name: string, args: Record<string, unknown>) => runTool(s.root, name, { document: id, ...args }, { token });
    expect((await agent("write", { files: { "images/chart.png": { blob: hash, size: bytes.length } } })).result.waiting).toEqual([
      "images/chart.png",
    ]);
    await agent("edit", {
      path: "drawn.html",
      edits: [{ oldText: "</svg>", newText: `</svg>\n${CENTRED("images/chart.png")}` }],
    });
    await expect.poll(() => pendingParts(ed), UPLOAD).toEqual(["ph wait", expect.stringMatching(/^badge plain 0%chart\.png · from /)]);
    await expect
      .poll(async () => (await images(ed)).find((i) => i.alt == "chart.png"))
      .toEqual({ src: "images/chart.png", alt: "chart.png", size: "200x150", loaded: false });
    await expect.poll(async () => (await ed.alerts()).head).toBe("chart.png");
    await pressOn(ed.page, "#alerts .alerts-pill");
    // (Polled: the row says "waiting" until the server answers the write, after the quiet second on a busy machine:
    // 2026-12-10 11:28Z, 2026-12-14 03:33Z.)
    await expect
      .poll(async () => (await ed.alerts()).alerts)
      .toEqual([
        {
          title: "Uploading chart.png",
          count: "",
          detail: expect.stringMatching(/^Upload · by .*your agent$/),
          rows: ["waiting chart.png: 1 KB"],
          buttons: ["Cancel", "×"],
        },
      ]);
    expect((await fetch(`${s.root}/d/${id}/api/blobs/${hash}`, { method: "PUT", body: bytes })).status).toBe(200);
    await expect.poll(async () => (await images(ed)).find((i) => i.alt == "chart.png")?.loaded, UPLOAD).toBe(true);
    await expect.poll(() => pendingParts(ed)).toEqual([]);
    expected(tab);
  });

  test("a file that a message can't take, dropped on the agent's panel: a problem says why, and Add it to the document for the agent puts it in the document's files, with its path in the message", async ({
    tab,
  }) => {
    // (Before: only the image attached; of the PDF, no word.)
    await ed.page.keyboard.press("ControlOrMeta+j");
    await expect.poll(() => ed.eval<boolean>(`document.body.classList.contains("agent-open")`)).toBe(true);
    await pageStill(ed);
    const at = await ed.page.evaluate(() => {
      const r = document.getElementById("agent")!.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await (await dragAt(ed.page, at, [onDisk("report.pdf", 2000)])).drop();
    await expect
      .poll(async () => (await ed.alerts()).alerts)
      .toEqual([
        {
          title: "“report.pdf” is not attached",
          count: "",
          detail: "Agent · a message takes images and text files only.",
          rows: [],
          buttons: ["Add it to the document for the agent", "Remove"],
        },
      ]);
    await pressOn(ed.page, '#alerts [data-action="add"]');
    await expect.poll(() => ed.eval<string>(`document.getElementById("agent-input").value`)).toBe("files/report.pdf ");
    await expect.poll(files, UPLOAD).toEqual(expect.arrayContaining(["files/report.pdf"]));
    await expect.poll(async () => (await ed.alerts()).alerts).toEqual([]);
    expected(tab);
  });
});
